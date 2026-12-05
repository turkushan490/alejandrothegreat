import {
  AppleMusicExtractor,
  AttachmentExtractor,
  ReverbnationExtractor,
  SoundCloudExtractor,
  SpotifyExtractor,
  VimeoExtractor,
} from '@discord-player/extractor';
import { FFmpeg } from '@discord-player/ffmpeg';
import { Client, GatewayIntentBits, REST, Routes } from 'discord.js';
import { Player } from 'discord-player';
import { YoutubeiExtractor } from 'discord-player-youtubei';
import { getBot, listBots } from '../db.js';
import { cacheInfo, createCachedStream } from './audioCache.js';
import { commands } from './commands/index.js';
import { registerPlayerEvents } from './events/playerEvents.js';
import interactionCreateEvent from './events/interactionCreate.js';
import readyEvent from './events/ready.js';

// Runs once at startup so a broken audio pipeline (missing ffmpeg/opus)
// shows up clearly in the logs instead of silently queueing tracks that
// never actually play.
let diagnosticsLogged = false;
async function logAudioPipelineDiagnostics() {
  if (diagnosticsLogged) return;
  diagnosticsLogged = true;

  // youtubei.js logs a flood of harmless "[YOUTUBEJS][Text]: Unable to find
  // matching run ... Skipping..." WARNINGs while parsing search results. That
  // "Skipping" is about internal text parsing, not skipping songs - but it
  // buries the errors that actually matter. Drop to ERROR level.
  try {
    const { Log } = await import('youtubei.js');
    Log.setLevel(Log.Level.ERROR);
  } catch {
    /* non-fatal - just noisier logs */
  }

  const resolved = FFmpeg.resolveSafe();
  if (resolved) {
    console.log(`[audio] ffmpeg resolved: ${resolved.name} (${resolved.path}), version ${resolved.version}`);
  } else {
    console.error('[audio] Could not resolve an ffmpeg binary - playback will fail silently. Check that ffmpeg is installed in the container.');
  }

  try {
    await import('@discord-player/opus');
    console.log('[audio] @discord-player/opus loaded OK');
  } catch (err) {
    console.error('[audio] @discord-player/opus failed to load - playback will fail silently:', err.message);
  }

  // yt-dlp is what actually pulls audio from YouTube. If it's missing or
  // broken, playback fails silently, so surface its status at startup.
  try {
    const ytdl = (await import('youtube-dl-exec')).default;
    const version = await ytdl('', { version: true }).catch(() => null);
    if (version) {
      console.log(`[audio] yt-dlp available: ${String(version).trim()}`);
    } else {
      console.error('[audio] yt-dlp did not respond to --version - YouTube playback may fail. Ensure python3 is installed in the container.');
    }
  } catch (err) {
    console.error('[audio] yt-dlp check failed - YouTube playback may fail:', err.message);
  }
}

// Multiple independent Discord bot instances can run from this one
// container/process - each bot has its own Client + Player, keyed by its
// database id. There's no single "the bot" anymore; every caller resolves
// the instance it needs either by botId directly or by which guild it
// controls (see findInstanceForGuild).
const instances = new Map(); // botId -> { client, player, ytWatchdog }
const startPromises = new Map(); // botId -> in-flight start promise

// discord-player-youtubei's extractor id - we look it up by this to tell
// whether its InnerTube actually initialized.
const YT_EXTRACTOR_ID = 'com.retrouser955.discord-player.discord-player-youtubei';

// Registering the Youtubei extractor runs Innertube.create(), which reaches out
// to YouTube. If that single call fails (a transient network blip at startup),
// discord-player deletes the extractor from the store and EVERY search/resolve
// silently returns "no results" until the process is restarted - which is
// exactly what left the bot "dead". Retry with backoff so a blip doesn't brick
// search for days.
async function registerYoutubeExtractor(player) {
  const MAX = 4;
  for (let attempt = 1; attempt <= MAX; attempt++) {
    let ext = null;
    try {
      if (player.extractors.isRegistered(YT_EXTRACTOR_ID)) {
        await player.extractors.unregister(YT_EXTRACTOR_ID).catch(() => {});
      }
      ext = await player.extractors.register(YoutubeiExtractor, { createStream: createCachedStream(undefined) });
    } catch (err) {
      console.warn(`[audio] YouTube extractor register attempt ${attempt}/${MAX} threw: ${err.message}`);
    }
    if (ext && ext.innerTube) {
      console.log(`[audio] YouTube extractor ready${attempt > 1 ? ` (attempt ${attempt})` : ''}`);
      return true;
    }
    console.warn(`[audio] YouTube extractor not ready (attempt ${attempt}/${MAX}) - InnerTube init failed`);
    if (attempt < MAX) await new Promise((r) => setTimeout(r, 3000 * attempt));
  }
  console.error('[audio] YouTube extractor failed to initialize - the watchdog will keep retrying every few minutes.');
  return false;
}

// Every few minutes, if the Youtubei extractor is gone or never got its
// InnerTube, rebuild it. The check itself is free (no network) unless it's
// actually dead, so a transient failure self-heals instead of needing a
// manual restart.
function startYoutubeWatchdog(player) {
  const timer = setInterval(() => {
    const ext = player.extractors.get(YT_EXTRACTOR_ID);
    if (!ext || !ext.innerTube) {
      console.warn('[audio] YouTube extractor is down - re-initializing (watchdog)...');
      registerYoutubeExtractor(player).catch((e) => console.warn('[audio] watchdog re-init error:', e.message));
    }
  }, 5 * 60 * 1000);
  timer.unref?.();
  return timer;
}

export function getClient(botId) {
  return instances.get(botId)?.client || null;
}

export function getPlayer(botId) {
  return instances.get(botId)?.player || null;
}

export function getAllInstances() {
  return [...instances.entries()].map(([botId, inst]) => ({ botId, ...inst }));
}

export function isInstanceRunning(botId) {
  return Boolean(instances.get(botId)?.client?.isReady?.());
}

// Finds whichever running bot instance is actually a member of the given
// guild. Playback actions and web routes are guild-scoped, not bot-scoped,
// so this is the one lookup that makes multi-bot mostly transparent to
// the rest of the app.
export function findInstanceForGuild(guildId) {
  for (const [botId, inst] of instances) {
    if (inst.client.guilds.cache.has(guildId)) {
      return { botId, ...inst };
    }
  }
  return null;
}

export async function stopBotInstance(botId) {
  const inst = instances.get(botId);
  if (inst) {
    if (inst.ytWatchdog) clearInterval(inst.ytWatchdog);
    await inst.client.destroy();
  }
  instances.delete(botId);
}

export async function startBotInstance(botId) {
  if (startPromises.has(botId)) return startPromises.get(botId);

  const promise = (async () => {
    const bot = getBot(botId);
    if (!bot) throw new Error('Bot not found.');
    if (!bot.discordToken || !bot.discordClientId) {
      throw new Error('Bot is missing credentials.');
    }

    await stopBotInstance(botId);
    await logAudioPipelineDiagnostics();

    // Slash commands + interaction buttons only - no message-content
    // reading, so no privileged Message Content intent needed.
    const newClient = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
    });
    newClient.commands = commands;

    const newPlayer = new Player(newClient);
    // Download-then-play: our own createStream downloads the audio-only file
    // via yt-dlp and plays it from disk (smooth, and cached tracks replay
    // without re-hitting YouTube). See src/bot/audioCache.js.
    const ci = cacheInfo();
    console.log(`[audio] cache dir ${ci.dir} (${ci.count}/${ci.max} files)`);
    // Surface extractor activation errors instead of letting an unhandled
    // 'error' event escape the store.
    newPlayer.extractors.on('error', (_ctx, extractor, err) => {
      console.warn(`[audio] extractor error (${extractor?.identifier || 'unknown'}): ${err?.message || err}`);
    });
    // Resilient YouTube registration (retries if InnerTube init fails) - a
    // transient failure here used to silently brick all search until restart.
    await registerYoutubeExtractor(newPlayer);
    await newPlayer.extractors.register(SpotifyExtractor, {
      clientId: bot.spotifyClientId || undefined,
      clientSecret: bot.spotifyClientSecret || undefined,
    });
    await newPlayer.extractors.register(AppleMusicExtractor, {});
    await newPlayer.extractors.register(SoundCloudExtractor, {});
    await newPlayer.extractors.register(VimeoExtractor, {});
    await newPlayer.extractors.register(ReverbnationExtractor, {});
    await newPlayer.extractors.register(AttachmentExtractor, {});
    registerPlayerEvents(newPlayer);

    // Discord REST rate-limits delay outgoing requests (including the reply
    // to a slash command), which can push it past the 3s interaction window
    // and cause "Unknown interaction". Log them concisely so that congestion
    // is visible instead of silent.
    newClient.rest.on('rateLimited', (info) => {
      console.warn(`[ratelimit] ${info.method} ${info.route} - waiting ${info.timeToReset}ms (global: ${info.global})`);
    });

    // Opt-in verbose diagnostics for chasing playback stutter (buffer
    // underruns, re-buffering, voice connection jitter). Enable by setting
    // PLAYER_DEBUG=1 on the container; leave off for normal runs.
    if (process.env.PLAYER_DEBUG) {
      newPlayer.on('debug', (m) => console.log('[player]', m));
      newPlayer.events.on('debug', (queue, m) => console.log(`[queue ${queue.guild.id}]`, m));
      newPlayer.events.on('connection', (queue) =>
        console.log(`[voice ${queue.guild.id}] connected, ping ${queue.ping ?? '?'}ms`)
      );
    }

    newClient.once('ready', readyEvent);
    newClient.on('interactionCreate', interactionCreateEvent);

    const ytWatchdog = startYoutubeWatchdog(newPlayer);
    instances.set(botId, { client: newClient, player: newPlayer, ytWatchdog });

    await newClient.login(bot.discordToken);
    await deploySlashCommands(bot.discordToken, bot.discordClientId);
  })();

  startPromises.set(botId, promise);
  try {
    await promise;
  } finally {
    startPromises.delete(botId);
  }
}

export async function restartBotInstance(botId) {
  await stopBotInstance(botId);
  await startBotInstance(botId);
}

export async function startAllEnabledBots() {
  const bots = listBots().filter((b) => b.enabled);
  if (bots.length === 0) {
    console.log('[bot] No bots configured yet. Visit /setup.html to add one.');
    return;
  }
  for (const bot of bots) {
    try {
      await startBotInstance(bot.id);
    } catch (err) {
      console.error(`[bot] "${bot.name}" (${bot.id}) failed to start:`, err);
    }
  }
}

async function deploySlashCommands(token, clientId) {
  const body = [...commands.values()].map((c) => c.data.toJSON());
  const rest = new REST().setToken(token);
  console.log(`[bot] Deploying ${body.length} slash commands...`);
  await rest.put(Routes.applicationCommands(clientId), { body });
  console.log('[bot] Slash commands deployed.');
}
