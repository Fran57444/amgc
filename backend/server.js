import dns from 'node:dns';
dns.setServers(['8.8.8.8', '8.8.4.4']);

import dotenv from 'dotenv';
import express from 'express';
import mongoose from 'mongoose';
import cors from 'cors';
import compression from 'compression';
import multer from 'multer';
import { google } from 'googleapis';
import fs from 'fs';
import axios from 'axios';
import { createServer } from 'node:http';
import { hostname as getMachineHostname } from 'node:os';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import ytdl from '@distube/ytdl-core';
import youtubedl from 'youtube-dl-exec';
import { parseYtDlpDownloadProgress } from './youtubeDownloadProgress.js';
import { createAccessToken, verifyDesktopTokenForRefresh } from './accessToken.js';
import ffmpegPath from 'ffmpeg-static';
import { Server as SocketIOServer } from 'socket.io';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import {
  appendAccountQueueSongs,
  getAccountQueueSnapshotFingerprint,
  isCurrentAccountQueuePlayRequest
} from '../src/playbackQueue.js';
import {
  isPlaybackTransferConfirmed,
  isPlaybackTransferLockExpired,
  PLAYBACK_CONTROL_TRACK_TIMEOUT_MS,
  PLAYBACK_TRANSFER_AUDIO_TIMEOUT_MS,
  PLAYBACK_TRANSFER_TIMEOUT_MS,
  getPlaybackTransferResumeState,
  normalizePlaybackDeviceList,
  shouldPreferPersistedPlayback
} from '../src/playbackState.js';
import {
  createHash,
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
  timingSafeEqual
} from 'node:crypto';

const desktopDownloaderOnly = process.env.amgc_DESKTOP_DOWNLOADER === 'true';
if (!desktopDownloaderOnly) {
  dotenv.config({
    path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.env')
  });
}

const app = express();
if (process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1);
}
const jwtSecret = process.env.JWT_SECRET
  || (process.env.NODE_ENV === 'production' ? null : randomBytes(64).toString('hex'));
if (!jwtSecret) {
  throw new Error('JWT_SECRET debe estar configurado en producción y contener al menos 32 caracteres.');
}
if (jwtSecret.length < 32) {
  throw new Error('JWT_SECRET debe contener al menos 32 caracteres.');
}
const spotifyEncryptionKey = scryptSync(jwtSecret, 'amgc-spotify-refresh-token', 32);
let passwordMigrationComplete = false;
let databaseInitializationPromise = null;
const processStartedAt = new Date();
const renderActivity = {
  pageRequests: 0,
  apiRequests: 0,
  monitoredRequests: 0,
  lastExternalRequestAt: null,
  lastExternalRequestPath: null,
  lastMonitorRequestAt: null
};
function isMonitorRequest(req) {
  return String(req.get('user-agent') || '').startsWith('AMGC-Monitor/');
}
app.use(cors());
app.use(compression());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
app.use((req, res, next) => {
  const isMonitor = isMonitorRequest(req);
  const isApi = req.path.startsWith('/api/');
  const isSocket = req.path.startsWith('/socket.io/');
  if (isMonitor) {
    renderActivity.monitoredRequests += 1;
    renderActivity.lastMonitorRequestAt = new Date();
  } else if (!isSocket) {
    if (isApi) renderActivity.apiRequests += 1;
    else renderActivity.pageRequests += 1;
    renderActivity.lastExternalRequestAt = new Date();
    renderActivity.lastExternalRequestPath = req.path;
  }
  next();
});
if (desktopDownloaderOnly) {
  app.use((req, res, next) => {
    if ((req.method === 'POST' && req.path === '/desktop/yt-download')
      || (req.method === 'GET' && /^\/desktop\/media\/[\w-]{25,}$/.test(req.path))) {
      return next();
    }
    return res.sendStatus(404);
  });
}
if (!desktopDownloaderOnly) {
  app.use('/mp3', express.static(path.resolve(process.cwd(), 'public/mp3'), {
    maxAge: '1d',
    immutable: true
  }));
  app.get('/healthz', (_req, res) => {
    const isReady = isDatabaseReady() && passwordMigrationComplete;
    res.status(isReady ? 200 : 503).json({ status: isReady ? 'ok' : 'starting' });
  });
}

function isDatabaseReady() {
  return mongoose.connection.readyState === 1;
}

function ensureDatabaseConnection() {
  if (isDatabaseReady() && passwordMigrationComplete) return Promise.resolve();
  if (mongoose.connection.readyState !== 2 && databaseInitializationPromise && passwordMigrationComplete) {
    databaseInitializationPromise = null;
  }
  if (databaseInitializationPromise) return databaseInitializationPromise;

  const mongoUri = process.env.MONGO_URI
    || (process.env.NODE_ENV === 'production' ? '' : 'mongodb://localhost:27017/musicapp');
  if (!mongoUri) {
    return Promise.reject(new Error('Configura MONGO_URI con la URI de MongoDB Atlas en producción.'));
  }

  databaseInitializationPromise = mongoose.connect(mongoUri, {
    serverSelectionTimeoutMS: 10000,
    maxPoolSize: 5
  })
    .then(async () => {
      console.log('MongoDB Conectado');
      await bootstrapInitialAdmin();
      await migrateLegacyPasswords();
      passwordMigrationComplete = true;
    })
    .catch(error => {
      databaseInitializationPromise = null;
      console.error('Error conectando a MongoDB o migrando contraseñas:', error);
      throw error;
    });
  return databaseInitializationPromise;
}

if (!desktopDownloaderOnly) {
  ensureDatabaseConnection().catch(error => {
    console.error('La conexión inicial a MongoDB falló; se reintentará con la próxima petición.', error);
  });
}

function isValidObjectId(value) {
  return mongoose.Types.ObjectId.isValid(normalizeUserId(value));
}

async function requireUser(userId) {
  const normalizedId = normalizeUserId(userId);
  if (!normalizedId || !isValidObjectId(normalizedId)) return null;
  return User.findById(normalizedId);
}

const ALL_USER_PERMISSIONS = ['admin', 'manage_users', 'edit_songs', 'delete_songs'];

function hasPermission(user, permission) {
  return Boolean(user?.isAdmin)
    || (Array.isArray(user?.permissions)
      && (user.permissions.includes('admin') || user.permissions.includes(permission)));
}

async function authorizePermission(res, user, permission) {
  if (!user || !hasPermission(user, permission)) {
    res.status(403).json({ error: 'No tienes permiso para realizar esta acción.' });
    return false;
  }
  return true;
}

const userSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true },
  password: { type: String, required: true, select: false },
  isAdmin: { type: Boolean, default: false },
  permissions: [{ type: String }],
  isOnline: { type: Boolean, default: false },
  lastActive: { type: Date, default: Date.now },
  lastPlayed: {
    songId: String,
    songName: String,
    artist: String,
    cover: String,
    color: String,
    deviceName: String,
    currentTime: Number,
    duration: Number,
    isPlaying: Boolean,
    shuffle: Boolean,
    queueTitle: String,
    queuePlaylistId: String,
    queueIndex: Number,
    queueSongIds: [String],
    queueKind: String,
    queueAnchorSongId: String,
    repeatOne: Boolean,
    resumeAfterTransfer: Boolean,
    resumeSourceOnTransferFailure: Boolean,
    followingUserId: String,
    transferId: String,
    transferRequestId: String,
    transferTargetDeviceId: String,
    transferPending: Boolean,
    requestedSongId: String,
    deviceId: String,
    deviceType: String,
    sourceUpdatedAt: Number,
    playbackRevision: Number,
    clientSequence: Number,
    lastHeardAt: Date,
    updatedAt: Date
  },
  lastPlayedHistory: [{
    songId: String,
    songName: String,
    artist: String,
    cover: String,
    color: String,
    playedAt: Date
  }],
  accountQueue: { type: [String], default: [] },
  accountQueueSourceSongIds: { type: [String], default: [] },
  accountQueueName: { type: String, default: 'GENERAL' },
  accountQueueRevision: { type: Number, default: 0 },
  savedPlaylists: [{ type: String }],
  settings: {
    seekSeconds: { type: Number, default: 5 },
    maxVolume: { type: Number, default: 200 },
    secretPhrases: { type: [String], default: [] },
    secretPhrasesPersonal: { type: Boolean, default: false },
    discordImageText: { type: String, default: 'amgc' }
  },
  stats: {
    songsPlayed: { type: Number, default: 0 },
    listeningSeconds: { type: Number, default: 0 },
    songsAdded: { type: Number, default: 0 },
    songsEdited: { type: Number, default: 0 },
    playlistsCreated: { type: Number, default: 0 },
    playlistsSaved: { type: Number, default: 0 },
    friendsAdded: { type: Number, default: 0 },
    messagesSent: { type: Number, default: 0 },
    lastPlayedAt: Date
  },
  friends: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  profilePhoto: { type: String, default: '' },
  spotify: {
    refreshTokenEncrypted: { type: String, select: false },
    scopes: { type: [String], default: [] },
    profileId: { type: String, default: '', select: false }
  }
}, { timestamps: true });

const User = mongoose.model('User', userSchema);

const spotifyLikedTracksCachePageSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  snapshotId: { type: String, required: true },
  offset: { type: Number, required: true },
  pageSize: { type: Number, required: true },
  tracks: { type: [mongoose.Schema.Types.Mixed], default: [] },
  trackOffsets: { type: [Number], default: [] },
  total: { type: Number, default: 0 },
  hasMore: { type: Boolean, default: false },
  nextOffset: { type: Number, default: 0 }
}, { timestamps: true });
spotifyLikedTracksCachePageSchema.index(
  { userId: 1, snapshotId: 1, offset: 1, pageSize: 1 },
  { unique: true }
);
const SpotifyLikedTracksCachePage = mongoose.models.SpotifyLikedTracksCachePage
  || mongoose.model('SpotifyLikedTracksCachePage', spotifyLikedTracksCachePageSchema);

const spotifyLikedTracksCacheStateSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    unique: true
  },
  activeSnapshotId: { type: String, default: '' },
  pendingSnapshotId: { type: String, default: '' },
  total: { type: Number, default: 0 },
  completedAt: Date,
  quotaRetryAfterAt: Date
}, { timestamps: true });
const SpotifyLikedTracksCacheState = mongoose.models.SpotifyLikedTracksCacheState
  || mongoose.model('SpotifyLikedTracksCacheState', spotifyLikedTracksCacheStateSchema);

const playbackDeviceSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  deviceId: { type: String, required: true },
  deviceName: { type: String, required: true },
  deviceType: { type: String, enum: ['mobile', 'desktop'], required: true },
  firstSeenAt: { type: Date, default: Date.now },
  lastSeenAt: { type: Date, default: Date.now }
});
playbackDeviceSchema.index({ userId: 1, deviceId: 1 }, { unique: true });
const PlaybackDevice = mongoose.model('PlaybackDevice', playbackDeviceSchema);

const globalSettingsSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  secretPhrases: { type: [String], default: [] }
});
const GlobalSettings = mongoose.model('GlobalSettings', globalSettingsSchema);

const offlineListeningBatchSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  batchId: { type: String, required: true },
  seconds: { type: Number, required: true, min: 0 }
}, { timestamps: true });
offlineListeningBatchSchema.index({ userId: 1, batchId: 1 }, { unique: true });
const OfflineListeningBatch = mongoose.models.OfflineListeningBatch
  || mongoose.model('OfflineListeningBatch', offlineListeningBatchSchema);

async function hashPassword(password) {
  return bcrypt.hash(password, 12);
}

async function migrateLegacyPasswords() {
  const cursor = User.find({
    password: { $not: /^\$2[aby]\$\d{2}\$/ }
  }).select('+password').cursor();
  for await (const user of cursor) {
    user.password = await hashPassword(user.password);
    await user.save();
  }
}

async function bootstrapInitialAdmin() {
  if (await User.exists({})) return;
  const username = process.env.INITIAL_ADMIN_USERNAME?.trim();
  const password = process.env.INITIAL_ADMIN_PASSWORD;
  if (!username || !password) {
    console.warn('La base de datos no tiene usuarios. Configura INITIAL_ADMIN_USERNAME y INITIAL_ADMIN_PASSWORD para crear el primer administrador.');
    return;
  }
  if (password.length < 12 || password.length > 128) {
    throw new Error('INITIAL_ADMIN_PASSWORD debe tener entre 12 y 128 caracteres.');
  }
  await new User({
    username,
    password: await hashPassword(password),
    isAdmin: true,
    permissions: ALL_USER_PERMISSIONS,
    isOnline: false
  }).save();
  console.log('Se creó el administrador inicial desde variables de entorno.');
}

const songSchema = new mongoose.Schema({
  name: String,
  artist: String,
  cover: String,
  path: String,
  color: String,
  lyrics: String,
  lyricsReady: { type: Boolean, default: false },
  lyricColors: { type: [String], default: [] },
  lyricColorAssignments: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  duration: { type: Number, default: 0 },
  addedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  editedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  addedAt: { type: Date, default: Date.now },
  editedAt: Date
});
const Song = mongoose.model('Song', songSchema);

const songSuggestionSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 200 },
  artist: { type: String, required: true, trim: true, maxlength: 200 },
  coverUrl: { type: String, trim: true, maxlength: 2048, default: '' },
  duration: { type: Number, min: 0, max: 86400, default: 0 },
  spotifyTrackId: { type: String, trim: true, maxlength: 64, default: undefined },
  suggestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  suggestedByName: { type: String, required: true }
}, { timestamps: true });
const SongSuggestion = mongoose.model('SongSuggestion', songSuggestionSchema);

function getSpotifyConfiguration() {
  const clientId = process.env.SPOTIFY_CLIENT_ID?.trim();
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET?.trim();
  const redirectUri = process.env.SPOTIFY_REDIRECT_URI?.trim();
  return clientId && clientSecret && redirectUri ? { clientId, clientSecret, redirectUri } : null;
}

function encryptSpotifyRefreshToken(refreshToken) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', spotifyEncryptionKey, iv);
  const encrypted = Buffer.concat([cipher.update(refreshToken, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map(value => value.toString('base64url')).join('.');
}

function decryptSpotifyRefreshToken(encryptedToken) {
  const [iv, authTag, encrypted] = String(encryptedToken || '').split('.');
  if (!iv || !authTag || !encrypted) throw new Error('La conexión de Spotify no es válida; vuelve a vincular la cuenta.');
  const decipher = createDecipheriv('aes-256-gcm', spotifyEncryptionKey, Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(authTag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(encrypted, 'base64url')),
    decipher.final()
  ]).toString('utf8');
}

const spotifyAccessTokenCache = new Map();
const spotifyAccessTokenRefreshes = new Map();

async function getSpotifyAccessToken(user, forceRefresh = false) {
  const userId = String(user?._id || '');
  const pendingRefresh = spotifyAccessTokenRefreshes.get(userId);
  if (pendingRefresh) return pendingRefresh;
  const cachedToken = spotifyAccessTokenCache.get(userId);
  if (!forceRefresh && cachedToken?.expiresAt > Date.now() + 30_000) {
    return cachedToken.accessToken;
  }
  if (forceRefresh) spotifyAccessTokenCache.delete(userId);

  const refreshPromise = (async () => {
    const configuration = getSpotifyConfiguration();
    if (!configuration) {
      const error = new Error('Spotify no está configurado en el servidor.');
      error.statusCode = 503;
      throw error;
    }
    const linkedUser = await User.findById(user._id).select('+spotify.refreshTokenEncrypted');
    if (!linkedUser?.spotify?.refreshTokenEncrypted) {
      const error = new Error('Primero conecta tu cuenta de Spotify.');
      error.statusCode = 409;
      throw error;
    }
    const refreshToken = decryptSpotifyRefreshToken(linkedUser.spotify.refreshTokenEncrypted);
    const response = await axios.post(
      'https://accounts.spotify.com/api/token',
      new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
      {
        auth: { username: configuration.clientId, password: configuration.clientSecret },
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 15000
      }
    );
    if (response.data.refresh_token) {
      linkedUser.spotify.refreshTokenEncrypted = encryptSpotifyRefreshToken(response.data.refresh_token);
      await linkedUser.save();
    }
    const accessToken = response.data.access_token;
    if (typeof accessToken !== 'string' || !accessToken) {
      throw new Error('Spotify no devolvió un token de acceso válido.');
    }
    const expiresIn = Math.max(60, Number(response.data.expires_in) || 3600);
    spotifyAccessTokenCache.set(userId, {
      accessToken,
      expiresAt: Date.now() + expiresIn * 1000
    });
    return accessToken;
  })();
  spotifyAccessTokenRefreshes.set(userId, refreshPromise);
  try {
    return await refreshPromise;
  } finally {
    if (spotifyAccessTokenRefreshes.get(userId) === refreshPromise) {
      spotifyAccessTokenRefreshes.delete(userId);
    }
  }
}

const SPOTIFY_TRACKS_PER_PAGE = 1000;
const SPOTIFY_API_PAGE_SIZE = 50;
const SPOTIFY_API_REQUEST_INTERVAL_MS = 250;
const SPOTIFY_LIKED_TRACKS_RATE_LIMIT_RETRIES = 1;
const SPOTIFY_LIKED_TRACKS_MAX_RETRY_WAIT_MS = 8000;
const SPOTIFY_PLAYLIST_TRACKS_MAX = 5000;
const SPOTIFY_PLAYLIST_SCOPES = ['playlist-read-private', 'playlist-read-collaborative'];
const SPOTIFY_REQUIRED_SCOPES = [
  'user-library-read',
  'user-read-private',
  ...SPOTIFY_PLAYLIST_SCOPES
];
const spotifyUserProfileCache = new Map();

function getSpotifyProfileUrl(spotifyId, externalUrl = '') {
  try {
    const url = new URL(externalUrl);
    if (url.protocol === 'https:' && url.hostname === 'open.spotify.com' && /^\/user\/[^/]+\/?$/i.test(url.pathname)) {
      return url.toString().slice(0, 2048);
    }
  } catch {
    if (!spotifyId) return '';
  }
  return spotifyId ? `https://open.spotify.com/user/${encodeURIComponent(spotifyId)}` : '';
}

function getSpotifyDisplayName(displayName, spotifyId) {
  if (typeof displayName !== 'string') return '';
  const normalizedName = displayName.trim().slice(0, 100);
  return normalizedName && normalizedName !== spotifyId ? normalizedName : '';
}

function getSpotifyProfileImageUrl(imageUrl) {
  if (typeof imageUrl !== 'string') return '';
  try {
    const url = new URL(imageUrl);
    return url.protocol === 'https:' && url.hostname === 'i.scdn.co'
      ? url.toString().slice(0, 2048)
      : '';
  } catch {
    return '';
  }
}

function decodeSpotifyHtmlEntities(value) {
  const namedEntities = {
    amp: '&',
    apos: "'",
    gt: '>',
    lt: '<',
    nbsp: '\u00a0',
    quot: '"'
  };
  return value.replace(/&(#x[\da-f]+|#\d+|amp|apos|gt|lt|nbsp|quot);/gi, (entity, code) => {
    if (code[0] !== '#') return namedEntities[code.toLowerCase()] || entity;
    const isHex = code[1].toLowerCase() === 'x';
    const codePoint = Number.parseInt(code.slice(isHex ? 2 : 1), isHex ? 16 : 10);
    if (
      !Number.isFinite(codePoint)
      || codePoint <= 0
      || codePoint > 0x10ffff
      || (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) return entity;
    return String.fromCodePoint(codePoint);
  });
}

function getSpotifyOpenGraphValue(html, property) {
  const tags = html.match(/<meta\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const getAttribute = name => {
      const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
      return match ? (match[1] ?? match[2] ?? match[3] ?? '') : '';
    };
    if (getAttribute('property').toLowerCase() !== property) continue;
    return decodeSpotifyHtmlEntities(getAttribute('content')).trim().slice(0, 2048);
  }
  return '';
}

async function fetchSpotifyPublicProfilePage(spotifyId) {
  const response = await axios.get(getSpotifyProfileUrl(spotifyId), {
    headers: { Accept: 'text/html' },
    responseType: 'text',
    maxContentLength: 2 * 1024 * 1024,
    maxBodyLength: 2 * 1024 * 1024,
    maxRedirects: 0,
    timeout: 10000
  });
  const html = typeof response.data === 'string' ? response.data : '';
  return {
    name: getSpotifyDisplayName(getSpotifyOpenGraphValue(html, 'og:title'), spotifyId),
    photoUrl: getSpotifyProfileImageUrl(getSpotifyOpenGraphValue(html, 'og:image'))
  };
}

async function requestSpotifyApi(user, path, params = {}) {
  let accessToken = await getSpotifyAccessToken(user);
  let refreshed = false;
  let rateLimitRetries = 0;
  while (true) {
    try {
      return await axios.get(`https://api.spotify.com/v1/${path}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        params,
        timeout: 15000
      });
    } catch (error) {
      if (error.response?.status === 401 && !refreshed) {
        accessToken = await getSpotifyAccessToken(user, true);
        refreshed = true;
        continue;
      }
      if (error.response?.status !== 429 || rateLimitRetries >= 2) throw error;
      const retryAfterSeconds = Number(error.response.headers?.['retry-after']);
      const waitMs = Number.isFinite(retryAfterSeconds)
        ? Math.min(30_000, Math.max(1000, retryAfterSeconds * 1000))
        : 1000 * (rateLimitRetries + 1);
      rateLimitRetries += 1;
      await new Promise(resolve => setTimeout(resolve, waitMs));
    }
  }
}

async function getSpotifyUserProfiles(user, spotifyIds) {
  const now = Date.now();
  const userIds = [...new Set(spotifyIds.filter(Boolean))];
  const unknownUserIds = userIds
    .filter(userId => !spotifyUserProfileCache.has(userId)
      || spotifyUserProfileCache.get(userId).expiresAt <= now)
    .slice(0, 100);

  for (let offset = 0; offset < unknownUserIds.length; offset += 8) {
    await Promise.all(unknownUserIds.slice(offset, offset + 8).map(async userId => {
      const profile = {
        name: '',
        photoUrl: '',
        profileUrl: getSpotifyProfileUrl(userId)
      };
      let pageError = null;
      let apiError = null;
      try {
        const pageProfile = await fetchSpotifyPublicProfilePage(userId);
        profile.name ||= pageProfile.name;
        profile.photoUrl ||= pageProfile.photoUrl;
      } catch (error) {
        pageError = error;
      }
      if (!profile.name || !profile.photoUrl) {
        try {
          const response = await requestSpotifyApi(user, `users/${encodeURIComponent(userId)}`);
          profile.name ||= getSpotifyDisplayName(response.data.display_name, userId);
          profile.photoUrl ||= getSpotifyProfileImageUrl(response.data.images?.[0]?.url);
          profile.profileUrl = getSpotifyProfileUrl(userId, response.data.external_urls?.spotify);
        } catch (error) {
          apiError = error;
        }
      }
      const hasProfileData = Boolean(profile.name || profile.photoUrl);
      if (!hasProfileData) {
        const errorStatuses = [pageError, apiError]
          .filter(Boolean)
          .map(error => error.response?.status ? `HTTP ${error.response.status}` : error.code || 'error');
        console.warn(
          `No se pudo obtener un perfil público de Spotify${errorStatuses.length ? ` (${errorStatuses.join(', ')})` : ''}; se usará la atribución disponible.`
        );
      }
      spotifyUserProfileCache.set(userId, {
        ...profile,
        expiresAt: Date.now() + (hasProfileData ? 24 : 1) * 60 * 60 * 1000
      });
    }));
  }

  while (spotifyUserProfileCache.size > 1000) {
    spotifyUserProfileCache.delete(spotifyUserProfileCache.keys().next().value);
  }
  return new Map(userIds.map(userId => [userId, spotifyUserProfileCache.get(userId)]));
}

async function enrichSpotifyAddedByProfiles(user, items) {
  const profiles = await getSpotifyUserProfiles(user, items.map(item => item.spotifyAddedById));
  items.forEach(item => {
    const profile = profiles.get(item.spotifyAddedById);
    if (!profile) return;
    item.spotifyAddedByName ||= profile.name;
    item.spotifyAddedByPhoto ||= profile.photoUrl;
    item.spotifyAddedByUrl ||= profile.profileUrl;
  });
}

async function getUniqueLinkedAmgcSpotifyUsers(spotifyIds) {
  const uniqueSpotifyIds = [...new Set(spotifyIds.filter(Boolean))];
  if (!uniqueSpotifyIds.length) return new Map();
  const linkedUsers = await User.find({ 'spotify.profileId': { $in: uniqueSpotifyIds } })
    .select('username profilePhoto +spotify.profileId')
    .lean();
  const usernamesBySpotifyId = new Map();
  linkedUsers.forEach(user => {
    const spotifyId = user.spotify?.profileId;
    if (!spotifyId || !user.username) return;
    const users = usernamesBySpotifyId.get(spotifyId) || [];
    users.push({
      _id: String(user._id),
      username: user.username,
      profilePhoto: user.profilePhoto || ''
    });
    usernamesBySpotifyId.set(spotifyId, users);
  });
  return new Map(
    [...usernamesBySpotifyId.entries()]
      .filter(([_spotifyId, users]) => users.length === 1)
      .map(([spotifyId, users]) => [spotifyId, users[0]])
  );
}

async function shareCollaborativeSpotifyPlaylistsWithLinkedUser(userId, spotifyProfileId) {
  const normalizedUserId = normalizeUserId(userId);
  const normalizedSpotifyId = typeof spotifyProfileId === 'string' ? spotifyProfileId.trim() : '';
  if (!isValidObjectId(normalizedUserId) || !normalizedSpotifyId) return 0;

  const linkedUser = (await getUniqueLinkedAmgcSpotifyUsers([normalizedSpotifyId])).get(normalizedSpotifyId);
  if (!linkedUser || linkedUser._id !== String(normalizedUserId)) return 0;

  const playlists = await Playlist.find({
    userId: { $ne: normalizedUserId },
    sharedWith: { $ne: normalizedUserId },
    $or: [
      { spotifyOwnerId: normalizedSpotifyId },
      { 'spotifyTracks.spotifyAddedById': normalizedSpotifyId }
    ]
  }).select('_id').lean();
  if (!playlists.length) return 0;

  const updatedAt = new Date();
  const sharedPlaylists = await Promise.all(playlists.map(playlist => (
    Playlist.findOneAndUpdate(
      {
        _id: playlist._id,
        userId: { $ne: normalizedUserId },
        sharedWith: { $ne: normalizedUserId }
      },
      {
        $addToSet: { sharedWith: normalizedUserId },
        $set: { updatedAt }
      },
      { new: true }
    ).select('id userId sharedWith').lean()
  )));
  const newlyShared = sharedPlaylists.filter(Boolean);
  newlyShared.forEach(playlist => emitPlaylistChanged(playlist, playlist.userId));
  return newlyShared.length;
}

async function mapSpotifyAddedByNamesToAmgcUsers(items) {
  const linkedUsersBySpotifyId = await getUniqueLinkedAmgcSpotifyUsers(
    items.map(item => item.spotifyAddedById)
  );
  items.forEach(item => {
    const linkedUser = linkedUsersBySpotifyId.get(item.spotifyAddedById);
    if (linkedUser) item.spotifyAddedByName = linkedUser.username;
  });
}

async function fetchSpotifyPlaylistItems(user, playlistId, total) {
  if (total > SPOTIFY_PLAYLIST_TRACKS_MAX) {
    const error = new Error(`La playlist supera el límite de ${SPOTIFY_PLAYLIST_TRACKS_MAX} canciones admitidas.`);
    error.statusCode = 413;
    throw error;
  }
  const items = [];
  const itemCount = Math.max(0, Math.min(total, SPOTIFY_PLAYLIST_TRACKS_MAX));
  for (let offset = 0; offset < itemCount; offset += SPOTIFY_API_PAGE_SIZE) {
    const page = await requestSpotifyApi(
      user,
      `playlists/${encodeURIComponent(playlistId)}/items`,
      { limit: SPOTIFY_API_PAGE_SIZE, offset, additional_types: 'track,episode' }
    );
    (Array.isArray(page.data.items) ? page.data.items : []).forEach((item, index) => {
      const track = item?.item || item?.track || null;
      const rawCover = track?.album?.images?.[0]?.url || track?.images?.[0]?.url || '';
      let coverUrl = '';
      if (rawCover) {
        try {
          const parsedCover = new URL(rawCover);
          if (parsedCover.protocol === 'https:' && parsedCover.hostname === 'i.scdn.co') {
            coverUrl = parsedCover.toString().slice(0, 2048);
          }
        } catch {
          coverUrl = '';
        }
      }
      items.push({
        spotifyTrackId: typeof track?.id === 'string' && /^[A-Za-z0-9]{10,40}$/.test(track.id)
          ? track.id
          : '',
        uri: typeof track?.uri === 'string' ? track.uri.slice(0, 300) : '',
        position: offset + index,
        name: typeof track?.name === 'string' ? track.name.trim().slice(0, 200) : 'Contenido no disponible',
        artist: (track?.artists || []).map(artist => artist?.name).filter(Boolean).join(', ').slice(0, 200)
          || track?.show?.name?.slice(0, 200)
          || 'Artista desconocido',
        primaryArtist: (track?.artists || []).find(artist => artist?.name)?.name?.slice(0, 200) || '',
        spotifyAddedById: typeof item?.added_by?.id === 'string'
          ? item.added_by.id.slice(0, 100)
          : '',
        spotifyAddedByName: getSpotifyDisplayName(item?.added_by?.display_name, item?.added_by?.id),
        spotifyAddedByPhoto: getSpotifyProfileImageUrl(item?.added_by?.images?.[0]?.url),
        spotifyAddedByUrl: getSpotifyProfileUrl(
          item?.added_by?.id,
          item?.added_by?.external_urls?.spotify
        ),
        spotifyAddedAt: typeof item?.added_at === 'string' ? item.added_at : '',
        album: typeof track?.album?.name === 'string' ? track.album.name.slice(0, 200) : '',
        coverUrl,
        externalUrl: typeof track?.external_urls?.spotify === 'string'
          && /^https:\/\/open\.spotify\.com\/(?:track|episode)\//i.test(track.external_urls.spotify)
          ? track.external_urls.spotify.slice(0, 2048)
          : '',
        duration: Math.max(0, Math.round((Number(track?.duration_ms) || 0) / 1000)),
        local: item?.is_local === true || track?.is_local === true
      });
    });
  }
  await enrichSpotifyAddedByProfiles(user, items);
  return items.slice(0, itemCount);
}

async function fetchSpotifyLikedTracks(userId, accessToken, offset, limit = SPOTIFY_API_PAGE_SIZE) {
  let currentAccessToken = accessToken;
  let refreshedAccessToken = false;
  let rateLimitRetries = 0;
  while (true) {
    try {
      const response = await axios.get('https://api.spotify.com/v1/me/tracks', {
        headers: { Authorization: `Bearer ${currentAccessToken}` },
        params: { limit, offset },
        timeout: 15000
      });
      const items = Array.isArray(response.data.items) ? response.data.items : [];
      const total = Number(response.data.total) || 0;
      const tracks = [];
      const trackOffsets = [];
      items.forEach((item, index) => {
        if (item?.track && !item.track.is_local) {
          tracks.push(item.track);
          trackOffsets.push(offset + index);
        }
      });
      return {
        tracks,
        trackOffsets,
        total,
        hasMore: items.length > 0 && (Boolean(response.data.next) || offset + items.length < total),
        nextOffset: offset + items.length
      };
    } catch (error) {
      if (error.response?.status === 401 && !refreshedAccessToken) {
        currentAccessToken = await getSpotifyAccessToken({ _id: userId }, true);
        refreshedAccessToken = true;
        continue;
      }
      if (error.response?.status !== 429) throw error;
      const retryAfter = String(error.response.headers?.['retry-after'] || '').trim();
      const retryAfterSeconds = Number(retryAfter);
      const retryAt = Date.parse(retryAfter);
      const waitMs = Number.isFinite(retryAfterSeconds)
        ? Math.max(1000, retryAfterSeconds * 1000)
        : Number.isFinite(retryAt)
          ? Math.max(1000, retryAt - Date.now())
          : 1000 * (rateLimitRetries + 1);
      const spotifyReason = error.response?.data?.error?.reason || '';
      if (spotifyReason === 'QUOTA_EXCEEDED') {
        const quotaError = new Error('Spotify agotó la cuota de solicitudes de la aplicación.');
        quotaError.statusCode = 429;
        quotaError.code = 'SPOTIFY_QUOTA_EXCEEDED';
        quotaError.retryAfterMs = waitMs;
        quotaError.spotifyReason = spotifyReason;
        console.warn('Spotify agotó la cuota de Me gusta.', {
          offset,
          reason: spotifyReason,
          retryAfterMs: waitMs
        });
        throw quotaError;
      }
      if (
        rateLimitRetries >= SPOTIFY_LIKED_TRACKS_RATE_LIMIT_RETRIES
        || waitMs > SPOTIFY_LIKED_TRACKS_MAX_RETRY_WAIT_MS
      ) {
        const rateLimitError = new Error('Spotify está limitando temporalmente la carga. Inténtalo de nuevo en un momento.');
        rateLimitError.statusCode = 429;
        rateLimitError.code = 'SPOTIFY_RATE_LIMIT';
        rateLimitError.retryAfterMs = waitMs;
        console.warn('Spotify limitó la carga de Me gusta.', {
          offset,
          reason: spotifyReason || null,
          retryAfterMs: waitMs,
          retries: rateLimitRetries
        });
        throw rateLimitError;
      }
      rateLimitRetries += 1;
      await new Promise(resolve => setTimeout(resolve, waitMs));
    }
  }
}

const spotifyLikedTracksCache = new Map();

function getSpotifyLikedTracksCacheItem(track) {
  return {
    id: track.id,
    name: track.name,
    duration_ms: Math.max(0, Number(track.duration_ms) || 0),
    artists: (track.artists || []).map(artist => ({ name: artist?.name || '' })),
    album: {
      name: track.album?.name || '',
      images: track.album?.images?.[0]?.url
        ? [{ url: track.album.images[0].url }]
        : []
    },
    external_urls: {
      spotify: track.external_urls?.spotify || ''
    }
  };
}

async function getSpotifyLikedTracksCachePage(userId, offset, pageSize, requestedSnapshotId, refresh) {
  let state = await SpotifyLikedTracksCacheState.findOne({ userId }).lean();
  if (refresh && offset !== 0) {
    const error = new Error('La actualización de Me gusta debe comenzar desde el inicio.');
    error.statusCode = 400;
    throw error;
  }
  if (refresh && state?.quotaRetryAfterAt && state.quotaRetryAfterAt > new Date()) {
    const error = new Error('Spotify agotó la cuota de solicitudes de la aplicación.');
    error.statusCode = 429;
    error.code = 'SPOTIFY_QUOTA_EXCEEDED';
    error.spotifyReason = 'QUOTA_EXCEEDED';
    error.retryAfterMs = state.quotaRetryAfterAt.getTime() - Date.now();
    throw error;
  }
  let snapshotId = requestedSnapshotId;

  if (refresh) {
    const previousPendingSnapshotId = state?.pendingSnapshotId;
    snapshotId = randomBytes(16).toString('hex');
    await SpotifyLikedTracksCacheState.findOneAndUpdate(
      { userId },
      { $set: { pendingSnapshotId: snapshotId } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    if (previousPendingSnapshotId
      && previousPendingSnapshotId !== state?.activeSnapshotId
      && previousPendingSnapshotId !== snapshotId) {
      await SpotifyLikedTracksCachePage.deleteMany({
        userId,
        snapshotId: previousPendingSnapshotId
      });
    }
    state = await SpotifyLikedTracksCacheState.findOne({ userId }).lean();
  } else if (!snapshotId) {
    snapshotId = state?.activeSnapshotId || state?.pendingSnapshotId || '';
  }

  if (!snapshotId) {
    snapshotId = randomBytes(16).toString('hex');
    await SpotifyLikedTracksCacheState.findOneAndUpdate(
      { userId },
      { $set: { pendingSnapshotId: snapshotId } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    state = await SpotifyLikedTracksCacheState.findOne({ userId }).lean();
  }

  if (!/^[a-f0-9]{32}$/.test(snapshotId)
    || (snapshotId !== state?.activeSnapshotId && snapshotId !== state?.pendingSnapshotId)) {
    const error = new Error('La copia de Spotify cambió. Actualiza la lista e inténtalo de nuevo.');
    error.statusCode = 409;
    throw error;
  }

  const cachedPage = await SpotifyLikedTracksCachePage.findOne({
    userId,
    snapshotId,
    offset,
    pageSize
  }).lean();
  if (cachedPage) {
    return {
      page: cachedPage,
      snapshotId,
      fromCache: true
    };
  }

  if (state?.quotaRetryAfterAt && state.quotaRetryAfterAt > new Date()) {
    const error = new Error('Spotify agotó la cuota de solicitudes de la aplicación.');
    error.statusCode = 429;
    error.code = 'SPOTIFY_QUOTA_EXCEEDED';
    error.spotifyReason = 'QUOTA_EXCEEDED';
    error.retryAfterMs = state.quotaRetryAfterAt.getTime() - Date.now();
    throw error;
  }

  if (snapshotId === state.activeSnapshotId && state.completedAt) {
    if (offset >= state.total) {
      return {
        page: {
          tracks: [],
          total: state.total,
          hasMore: false,
          nextOffset: offset
        },
        snapshotId,
        fromCache: true
      };
    }
    const error = new Error('Falta una página de la copia guardada de Spotify. Actualiza la lista para reconstruirla.');
    error.statusCode = 503;
    throw error;
  }

  return { page: null, snapshotId, fromCache: false };
}

async function saveSpotifyLikedTracksCachePage(userId, snapshotId, offset, pageSize, page) {
  await SpotifyLikedTracksCachePage.updateOne(
    { userId, snapshotId, offset, pageSize },
    {
      $set: {
        tracks: page.tracks.map(getSpotifyLikedTracksCacheItem),
        trackOffsets: page.trackOffsets,
        total: page.total,
        hasMore: page.hasMore,
        nextOffset: page.nextOffset
      }
    },
    { upsert: true }
  );

  const update = page.hasMore
    ? {
      pendingSnapshotId: snapshotId,
      total: page.total
    }
    : {
      activeSnapshotId: snapshotId,
      pendingSnapshotId: '',
      total: page.total,
      completedAt: new Date(),
      quotaRetryAfterAt: null
    };
  const result = await SpotifyLikedTracksCacheState.updateOne(
    {
      userId,
      $or: [{ pendingSnapshotId: snapshotId }, { activeSnapshotId: snapshotId }]
    },
    { $set: update }
  );
  if (!result.matchedCount) {
    await SpotifyLikedTracksCachePage.deleteOne({ userId, snapshotId, offset, pageSize });
    const error = new Error('La copia de Spotify cambió durante la carga. Vuelve a actualizar la lista.');
    error.statusCode = 409;
    throw error;
  }

  if (!page.hasMore) {
    await SpotifyLikedTracksCachePage.deleteMany({
      userId,
      snapshotId: { $ne: snapshotId }
    });
  }
}

async function getSpotifyLikedTracksCacheBatch(userId, offset, snapshotId, firstPage, getAccessToken) {
  const tracks = [];
  const trackOffsets = [];
  const batchEndOffset = offset + SPOTIFY_TRACKS_PER_PAGE;
  let pageOffset = offset;
  let page = firstPage;
  let accessToken = '';
  let total = 0;
  let nextOffset = offset;
  let hasMore = true;

  while (pageOffset < batchEndOffset && hasMore) {
    if (!page) {
      const cached = await getSpotifyLikedTracksCachePage(
        userId,
        pageOffset,
        SPOTIFY_API_PAGE_SIZE,
        snapshotId,
        false
      );
      page = cached.page;
      if (!page) {
        if (pageOffset > offset) {
          await new Promise(resolve => setTimeout(resolve, SPOTIFY_API_REQUEST_INTERVAL_MS));
        }
        if (!accessToken) accessToken = await getAccessToken();
        page = await fetchSpotifyLikedTracks(userId, accessToken, pageOffset);
        await saveSpotifyLikedTracksCachePage(
          userId,
          snapshotId,
          pageOffset,
          SPOTIFY_API_PAGE_SIZE,
          page
        );
      }
    }

    tracks.push(...page.tracks);
    trackOffsets.push(...page.trackOffsets);
    total = page.total;
    nextOffset = page.nextOffset;
    hasMore = page.hasMore;
    if (hasMore) {
      if (!Number.isInteger(nextOffset) || nextOffset <= pageOffset) {
        throw new Error('Spotify no avanzó al cargar la lista. Inténtalo de nuevo.');
      }
      pageOffset = nextOffset;
      page = null;
    }
  }

  return { tracks, trackOffsets, total, hasMore, nextOffset };
}

async function getSpotifyLikedTracksPage(userId, accessToken, offset = 0, refresh = false) {
  const cacheKey = String(userId);
  let cached = spotifyLikedTracksCache.get(cacheKey);
  if (refresh || (cached && Date.now() - cached.cachedAt >= 60_000)) {
    spotifyLikedTracksCache.delete(cacheKey);
    cached = null;
  }
  const cachedPage = cached?.pages.get(offset);
  if (cachedPage) return cachedPage;

  const tracks = [];
  const trackOffsets = [];
  let total = 0;
  let nextOffset = offset;
  let hasMore = true;
  for (
    let pageOffset = offset;
    pageOffset < offset + SPOTIFY_TRACKS_PER_PAGE && hasMore;
    pageOffset += SPOTIFY_API_PAGE_SIZE
  ) {
    if (pageOffset > offset) {
      await new Promise(resolve => setTimeout(resolve, SPOTIFY_API_REQUEST_INTERVAL_MS));
    }
    const page = await fetchSpotifyLikedTracks(userId, accessToken, pageOffset);
    tracks.push(...page.tracks);
    trackOffsets.push(...page.trackOffsets);
    total = page.total;
    nextOffset = page.nextOffset;
    if (!page.hasMore) {
      hasMore = false;
    }
  }
  const page = { tracks, trackOffsets, total, hasMore, nextOffset };
  const now = Date.now();
  for (const [key, entry] of spotifyLikedTracksCache) {
    if (now - entry.cachedAt >= 60_000) spotifyLikedTracksCache.delete(key);
  }
  if (spotifyLikedTracksCache.size >= 100) {
    spotifyLikedTracksCache.delete(spotifyLikedTracksCache.keys().next().value);
  }
  cached = spotifyLikedTracksCache.get(cacheKey) || { pages: new Map(), cachedAt: now };
  cached.pages.set(offset, page);
  cached.cachedAt = now;
  spotifyLikedTracksCache.set(cacheKey, cached);
  return page;
}

async function getSpotifyLikedTracksByIds(userId, accessToken, trackIds) {
  const found = new Map();
  const remaining = new Set(trackIds);
  let offset = 0;
  let total = Number.POSITIVE_INFINITY;
  while (remaining.size && offset < total) {
    const page = await getSpotifyLikedTracksPage(userId, accessToken, offset);
    total = page.total;
    for (const track of page.tracks) {
      if (remaining.has(track.id)) {
        found.set(track.id, track);
        remaining.delete(track.id);
      }
    }
    if (!page.hasMore) break;
    offset = page.nextOffset;
  }
  return found;
}

function normalizeSongMetadata(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLocaleLowerCase('es');
}

function normalizeSongTitle(value) {
  return normalizeSongMetadata(value)
    .replace(/\s*(?:\(\s*|\[\s*)(?:feat(?:uring)?|ft)\.?\s+.*?(?:\)|\])\s*$/iu, '')
    .replace(/\s+(?:[-–—]\s+)?(?:feat(?:uring)?|ft)\.?\s+.*$/iu, '')
    .replace(/\s*(?:[-–—]\s*)?(?:\(?\s*)?(?:\d{4}\s+)?(?:remaster(?:ed)?|live|radio edit|deluxe(?: edition)?|single version|album version|version)\b[^)]*\)?\s*$/i, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function isSimilarSongTitle(first, second) {
  const left = normalizeSongTitle(first);
  const right = normalizeSongTitle(second);
  if (!left || !right) return false;
  if (left === right) return true;

  const shorter = left.length <= right.length ? left : right;
  const longer = left.length > right.length ? left : right;
  const shorterWords = shorter.split(' ');
  const longerWords = longer.split(' ');
  const isContiguousTitle = shorter.length >= 8
    && (shorterWords.length > 1 || shorter.length >= 10)
    && longerWords.some((_word, startIndex) => (
      shorterWords.every((word, wordIndex) => longerWords[startIndex + wordIndex] === word)
    ));
  if (isContiguousTitle) return true;

  const maxDistance = shorter.length >= 24 ? 2 : shorter.length >= 12 ? 1 : 0;
  if (!maxDistance || longer.length - shorter.length > maxDistance) return false;
  let previous = Array.from({ length: shorter.length + 1 }, (_value, index) => index);
  for (let row = 1; row <= longer.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= shorter.length; column += 1) {
      current[column] = Math.min(
        current[column - 1] + 1,
        previous[column] + 1,
        previous[column - 1] + (longer[row - 1] === shorter[column - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[shorter.length] <= maxDistance;
}

function getArtistCreditNames(artist) {
  return [...new Set(
    String(artist || '')
      .split(/\s*(?:[,;]|\b(?:feat(?:uring)?|ft)\.?)\s*|\s+[&×]\s+/iu)
      .map(name => normalizeSongMetadata(name))
      .filter(Boolean)
  )];
}

function getPrimaryArtistName(artist) {
  return String(artist || '')
    .split(/\s*(?:[,;]|\b(?:feat(?:uring)?|ft)\.?)\s*|\s+[&×]\s+/iu)[0]
    .trim();
}

function isSimilarSongMetadata(name, artist, candidate, primaryArtist = '') {
  if (!isSimilarSongTitle(name, candidate?.name)) return false;
  const sourceArtists = new Set([
    ...getArtistCreditNames(artist),
    normalizeSongMetadata(primaryArtist)
  ].filter(Boolean));
  return getArtistCreditNames(candidate?.artist)
    .some(candidateArtist => sourceArtists.has(candidateArtist));
}

function groupSongsByArtist(songs) {
  const songsByArtist = new Map();
  for (const song of songs) {
    for (const artist of getArtistCreditNames(song.artist)) {
      const matchingSongs = songsByArtist.get(artist) || [];
      matchingSongs.push(song);
      songsByArtist.set(artist, matchingSongs);
    }
  }
  return songsByArtist;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildArtistSearchConditions(metadata) {
  const artists = new Set();
  for (const item of metadata) {
    const credits = typeof item === 'string'
      ? getArtistCreditNames(item)
      : [
        ...getArtistCreditNames(item.artist),
        normalizeSongMetadata(item.primaryArtist)
      ].filter(Boolean);
    for (const artist of credits) artists.add(artist);
  }
  return Array.from(artists, artist => ({
    artist: {
      $regex: `(?:^|[,;&×]\\s*|\\b(?:feat(?:uring)?|ft)\\.?\\s+)${escapeRegex(artist)}`,
      $options: 'i'
    }
  }));
}

function getSongCandidatesByArtists(songsByArtist, artist, primaryArtist = '') {
  const artistNames = new Set([
    ...getArtistCreditNames(artist),
    normalizeSongMetadata(primaryArtist)
  ].filter(Boolean));
  return [...new Set([...artistNames].flatMap(name => songsByArtist.get(name) || []))];
}

function addSongToArtistGroups(songsByArtist, song, artist, primaryArtist = '') {
  const artistNames = new Set([
    ...getArtistCreditNames(artist),
    normalizeSongMetadata(primaryArtist)
  ].filter(Boolean));
  for (const artistName of artistNames) {
    const matchingSongs = songsByArtist.get(artistName) || [];
    matchingSongs.push(song);
    songsByArtist.set(artistName, matchingSongs);
  }
}

function findBestSongMatch(candidates, name, artist, primaryArtist = '') {
  const matches = candidates.filter(candidate =>
    isSimilarSongMetadata(name, artist, candidate, primaryArtist)
  );
  if (matches.length <= 1) return matches[0] || null;

  const exactTitleMatches = matches.filter(candidate => (
    normalizeSongTitle(candidate.name) === normalizeSongTitle(name)
  ));
  if (!exactTitleMatches.length) return null;

  const normalizedPrimaryArtist = normalizeSongMetadata(primaryArtist || getPrimaryArtistName(artist));
  const exactPrimaryArtistMatch = exactTitleMatches.find(candidate => (
    getArtistCreditNames(candidate.artist).includes(normalizedPrimaryArtist)
  ));
  return exactPrimaryArtistMatch || exactTitleMatches[0];
}

function hasSongMatch(candidates, name, artist, primaryArtist = '') {
  return candidates.some(candidate =>
    isSimilarSongMetadata(name, artist, candidate, primaryArtist)
  );
}

function isSongSuggestionPlaceholder(name, artist) {
  return normalizeSongMetadata(name) === 'cancion'
    && normalizeSongMetadata(artist) === 'artista';
}

function songMetadataCollation() {
  return { locale: 'es', strength: 1 };
}

const playlistSchema = new mongoose.Schema({
  id: String,
  name: String,
  desc: String,
  photo: String,
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  sharedWith: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  tracks: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Song' }],
  trackDetails: [{
    songId: { type: mongoose.Schema.Types.ObjectId, ref: 'Song' },
    addedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    addedAt: { type: Date },
    editedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    editedAt: { type: Date }
  }],
  spotifyPlaylistId: { type: String, default: undefined },
  spotifyOwnerId: { type: String, default: '' },
  spotifyOwnerName: { type: String, default: '' },
  spotifyOwnerPhoto: { type: String, default: '' },
  spotifyOwnerUrl: { type: String, default: '' },
  spotifyOwnerAmgcUserId: { type: String, default: '' },
  spotifyCollaborative: { type: Boolean, default: false },
  spotifySnapshotId: { type: String, default: '' },
  spotifyAttributionVersion: { type: Number, default: 0 },
  spotifyImageKey: { type: String, default: '' },
  spotifyCheckedAt: { type: Date },
  spotifyTracks: [{
    spotifyTrackId: { type: String, default: '' },
    uri: { type: String, default: '' },
    songId: { type: mongoose.Schema.Types.ObjectId, ref: 'Song' },
    manuallyLinked: { type: Boolean, default: false },
    position: { type: Number, required: true },
    name: { type: String, default: '' },
    artist: { type: String, default: '' },
    primaryArtist: { type: String, default: '' },
    spotifyAddedById: { type: String, default: '' },
    spotifyAddedByName: { type: String, default: '' },
    spotifyAddedByPhoto: { type: String, default: '' },
    spotifyAddedByUrl: { type: String, default: '' },
    spotifyAddedAt: { type: String, default: '' },
    album: { type: String, default: '' },
    coverUrl: { type: String, default: '' },
    externalUrl: { type: String, default: '' },
    duration: { type: Number, default: 0 },
    local: { type: Boolean, default: false }
  }],
  duration: { type: Number, default: 0 },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
});
playlistSchema.index({ userId: 1 });
playlistSchema.index({ sharedWith: 1 });
playlistSchema.index(
  { userId: 1, spotifyPlaylistId: 1 },
  { unique: true, partialFilterExpression: { spotifyPlaylistId: { $type: 'string' } } }
);
const Playlist = mongoose.model('Playlist', playlistSchema);

function normalizeUserId(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') {
    if (typeof value.toHexString === 'function') return value.toHexString();
    return normalizeUserId(value._id || value.id || value.userId);
  }
  if (typeof value !== 'string') return String(value);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if ((trimmed.startsWith('{') && trimmed.endsWith('}'))
    || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    try {
      return normalizeUserId(JSON.parse(trimmed));
    } catch {
    }
  }
  return trimmed;
}

const publicApiRoutes = new Set([
  'POST /auth/login',
  'POST /auth/desktop-session/refresh',
  'GET /songs',
  'GET /health',
  'GET /spotify/callback'
]);

app.use('/api', async (_req, res, next) => {
  try {
    await ensureDatabaseConnection();
    next();
  } catch (error) {
    console.error('La API no pudo conectarse a MongoDB.', error);
    res.status(503).json({
      error: 'La base de datos no está disponible. Verifica MONGO_URI y el acceso de red de MongoDB Atlas.'
    });
  }
});

app.use('/api', async (req, res, next) => {
  if (process.env.NODE_ENV === 'production' && !req.secure) {
    return res.status(400).json({ error: 'La API requiere una conexión HTTPS.' });
  }
  if (publicApiRoutes.has(`${req.method} ${req.path}`) || (req.method === 'GET' && req.path.startsWith('/media/'))) {
    return next();
  }

  const authorization = req.get('authorization') || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (!token) return res.status(401).json({ error: 'Debes iniciar sesión para continuar.' });

  try {
    const payload = jwt.verify(token, jwtSecret);
    const userId = normalizeUserId(payload.sub);
    if (!userId || !isValidObjectId(userId)) {
      return res.status(401).json({ error: 'La sesión no es válida. Inicia sesión nuevamente.' });
    }

    const user = await User.findById(userId).select('username isAdmin permissions');
    if (!user) return res.status(401).json({ error: 'La cuenta asociada a esta sesión ya no existe.' });

    const actorFields = [
      req.body?.userId,
      req.body?.requesterId,
      req.body?.sender,
      req.body?.fromUserId,
      req.query.requesterId
    ].filter(value => value !== undefined && value !== null && value !== '');
    if (actorFields.some(value => normalizeUserId(value) !== String(user._id))) {
      return res.status(403).json({ error: 'La identidad indicada no coincide con la sesión autenticada.' });
    }

    req.user = user;
    return next();
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return res.status(401).json({ error: 'La sesión no es válida o ha expirado. Inicia sesión nuevamente.' });
    }
    return next(error);
  }
});

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    database: isDatabaseReady() ? 'connected' : 'disconnected',
    processStartedAt,
    realtimeConnections: realtimeIo ? realtimeIo.engine.clientsCount : 0,
    activity: renderActivity
  });
});

const messageSchema = new mongoose.Schema({
  sender: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  receiver: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  content: { type: String, required: true },
  type: { type: String, enum: ['chat', 'playlist_invitation'], default: 'chat' },
  playlistId: String,
  invitationStatus: { type: String, enum: ['pending', 'accepted', 'declined'], default: undefined },
  clientId: String,
  readAt: Date,
  timestamp: { type: Date, default: Date.now }
});
messageSchema.index({ sender: 1, receiver: 1, timestamp: 1, _id: 1 });
messageSchema.index({ receiver: 1, sender: 1, timestamp: 1, _id: 1 });
const Message = mongoose.model('Message', messageSchema);
let realtimeIo = null;
const playbackStateByUser = new Map();
const playbackSocketByUser = new Map();
const playbackTransferTargetByUser = new Map();
const playbackTransferInProgressByUser = new Map();
const playbackTransferLockStartedAtByUser = new Map();
const accountQueueByUser = new Map();
const accountQueueLoadPromisesByUser = new Map();
const accountQueueMutationPromisesByUser = new Map();
const accountQueueAddRequestPromisesById = new Map();
const listenTogetherQueueSessions = new Map();
const listenTogetherQueueSessionByUser = new Map();

function getNextPlaybackRevision(userId, playback) {
  const current = playbackStateByUser.get(String(userId));
  const persistedRevision = Number(playback?.playbackRevision) || 0;
  const cachedRevision = Number(current?.playbackRevision) || 0;
  return Math.max(persistedRevision, cachedRevision) + 1;
}

function setPlaybackTransferLock(userId, transferId) {
  playbackTransferInProgressByUser.set(userId, transferId);
  playbackTransferLockStartedAtByUser.set(userId, Date.now());
}

function clearPlaybackTransferLock(userId, expectedTransferId = '') {
  if (
    expectedTransferId
    && playbackTransferInProgressByUser.get(userId) !== expectedTransferId
  ) return false;
  playbackTransferInProgressByUser.delete(userId);
  playbackTransferLockStartedAtByUser.delete(userId);
  return true;
}

function hasActivePlaybackTransferLock(userId) {
  const transferId = playbackTransferInProgressByUser.get(userId);
  if (!transferId) return false;
  const startedAt = playbackTransferLockStartedAtByUser.get(userId);
  if (isPlaybackTransferLockExpired(startedAt)) {
    clearPlaybackTransferLock(userId, transferId);
    return false;
  }
  return true;
}

function normalizePlaybackDeviceName(deviceName) {
  return typeof deviceName === 'string'
    ? deviceName
      .replace(/\s*(?:·|[-–—])\s*(?:Microsoft Edge|Edge|Chrome|Chromium|Firefox|Safari|Opera|Brave|Samsung Internet|AMGC)\s*$/i, '')
      .trim()
      .slice(0, 80)
    : '';
}

function normalizeSharedPlaybackCover(cover) {
  if (typeof cover !== 'string') return '';
  const normalized = cover.trim();
  if (!normalized || normalized === '/img/vinculo.png' || normalized.length > 4096) return '';
  if (/^(?:https?:\/\/|\/)/i.test(normalized)) return normalized;
  return /^[a-z][a-z\d+.-]*:/i.test(normalized) ? '' : normalized;
}

async function getAccountQueueSnapshot(userId) {
  const cachedQueue = accountQueueByUser.get(userId);
  if (cachedQueue) return cachedQueue;

  let loadPromise = accountQueueLoadPromisesByUser.get(userId);
  if (!loadPromise) {
    loadPromise = User.findById(userId)
      .select('accountQueue accountQueueSourceSongIds accountQueueName accountQueueRevision')
      .lean()
      .then(user => {
        const currentQueue = accountQueueByUser.get(userId);
        if (currentQueue) return currentQueue;
        const queue = {
          revision: Math.max(0, Number(user?.accountQueueRevision) || 0),
          songIds: Array.isArray(user?.accountQueue)
            ? user.accountQueue.map(String)
            : [],
          sourceSongIds: Array.isArray(user?.accountQueueSourceSongIds)
            ? user.accountQueueSourceSongIds.map(String)
            : [],
          queueName: typeof user?.accountQueueName === 'string' && user.accountQueueName.trim()
            ? user.accountQueueName.trim()
            : 'GENERAL'
        };
        accountQueueByUser.set(userId, queue);
        return queue;
      })
      .finally(() => {
        if (accountQueueLoadPromisesByUser.get(userId) === loadPromise) {
          accountQueueLoadPromisesByUser.delete(userId);
        }
      });
    accountQueueLoadPromisesByUser.set(userId, loadPromise);
  }
  return loadPromise;
}

async function runAccountQueueMutation(userId, operation) {
  const previousMutation = accountQueueMutationPromisesByUser.get(userId) || Promise.resolve();
  const currentMutation = previousMutation.catch(() => {}).then(operation);
  accountQueueMutationPromisesByUser.set(userId, currentMutation);
  try {
    return await currentMutation;
  } catch (error) {
    console.error('No se pudo completar una operación de cola de la cuenta.', error);
    return { success: false, error: 'No se pudo actualizar la cola de la cuenta.' };
  } finally {
    if (accountQueueMutationPromisesByUser.get(userId) === currentMutation) {
      accountQueueMutationPromisesByUser.delete(userId);
    }
  }
}

function syncListenTogetherJamQueue(userId, queue) {
  const sessionId = listenTogetherQueueSessionByUser.get(String(userId));
  const session = sessionId ? listenTogetherQueueSessions.get(sessionId) : null;
  if (!session || session.hostId !== String(userId) || !session.jamActive) return;
  const sourceSongIds = Array.isArray(queue.sourceSongIds) ? queue.sourceSongIds.map(String) : [];
  const upcomingSongIds = Array.isArray(queue.songIds) ? queue.songIds.map(String) : [];
  const queueName = typeof queue.queueName === 'string' && queue.queueName.trim()
    ? queue.queueName.trim()
    : 'GENERAL';
  if (
    session.songIds.join(',') === sourceSongIds.join(',')
    && session.upcomingSongIds.join(',') === upcomingSongIds.join(',')
    && session.queueName === queueName
  ) return;
  session.songIds = sourceSongIds;
  session.upcomingSongIds = upcomingSongIds;
  session.queueName = queueName;
  session.queueRevision += 1;
  realtimeIo?.to(session.room).emit('listenTogetherQueueSnapshot', {
    sessionId: session.sessionId,
    revision: session.queueRevision,
    songIds: [...session.songIds],
    upcomingSongIds: [...session.upcomingSongIds],
    queueName: session.queueName
  });
}

async function persistListenTogetherJamQueue(session) {
  if (!session?.jamActive) return { success: true };
  const userId = String(session.hostId);
  return runAccountQueueMutation(userId, async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const currentUser = await User.findById(userId)
        .select('accountQueue accountQueueSourceSongIds accountQueueName accountQueueRevision')
        .lean();
      if (!currentUser) {
        return { success: false, error: 'No se encontró la cuenta anfitriona de la Jam.' };
      }
      const songIds = [...session.upcomingSongIds].map(String);
      const sourceSongIds = [...session.songIds].map(String);
      const queueName = session.queueName || 'GENERAL';
      const currentRevision = Math.max(0, Number(currentUser.accountQueueRevision) || 0);
      const currentSongIds = Array.isArray(currentUser.accountQueue)
        ? currentUser.accountQueue.map(String)
        : [];
      const currentSourceSongIds = Array.isArray(currentUser.accountQueueSourceSongIds)
        ? currentUser.accountQueueSourceSongIds.map(String)
        : [];
      const currentQueueName = typeof currentUser.accountQueueName === 'string'
        && currentUser.accountQueueName.trim()
        ? currentUser.accountQueueName.trim()
        : 'GENERAL';
      if (
        currentSongIds.join(',') === songIds.join(',')
        && currentSourceSongIds.join(',') === sourceSongIds.join(',')
        && currentQueueName === queueName
      ) {
        const snapshot = {
          revision: currentRevision,
          songIds: currentSongIds,
          sourceSongIds: currentSourceSongIds,
          queueName: currentQueueName
        };
        accountQueueByUser.set(userId, snapshot);
        return { success: true, revision: currentRevision, unchanged: true };
      }
      const revisionFilter = currentRevision === 0
        ? {
          $or: [
            { accountQueueRevision: 0 },
            { accountQueueRevision: { $exists: false } }
          ]
        }
        : { accountQueueRevision: currentRevision };
      const savedUser = await User.findOneAndUpdate(
        { _id: userId, ...revisionFilter },
        {
          $set: {
            accountQueue: songIds,
            accountQueueSourceSongIds: sourceSongIds,
            accountQueueName: queueName,
            accountQueueRevision: currentRevision + 1
          }
        },
        { returnDocument: 'after' }
      )
        .select('accountQueue accountQueueSourceSongIds accountQueueName accountQueueRevision')
        .lean();
      if (!savedUser) continue;
      const snapshot = {
        revision: Math.max(0, Number(savedUser.accountQueueRevision) || 0),
        songIds: Array.isArray(savedUser.accountQueue) ? savedUser.accountQueue.map(String) : [],
        sourceSongIds: Array.isArray(savedUser.accountQueueSourceSongIds)
          ? savedUser.accountQueueSourceSongIds.map(String)
          : [],
        queueName: typeof savedUser.accountQueueName === 'string' && savedUser.accountQueueName.trim()
          ? savedUser.accountQueueName.trim()
          : 'GENERAL'
      };
      accountQueueByUser.set(userId, snapshot);
      realtimeIo?.to(`user:${userId}`).emit('accountQueueSnapshot', snapshot);
      syncListenTogetherJamQueue(userId, snapshot);
      return { success: true, revision: snapshot.revision };
    }
    return { success: false, error: 'La cola de la cuenta cambió durante la Jam; vuelve a sincronizarla.' };
  });
}

function inferPlaybackDeviceName(userAgent, deviceType) {
  const agent = typeof userAgent === 'string' ? userAgent : '';
  const androidModel = agent.match(/Android\s+[^;]+;\s*([^;)]+)/i)?.[1]
    ?.replace(/\s+Build.*$/i, '')
    .trim();
  if (deviceType === 'mobile') {
    return normalizePlaybackDeviceName(androidModel
      || (/\biPad\b/i.test(agent) ? 'iPad'
        : /\biPhone\b/i.test(agent) ? 'iPhone'
          : /\bAndroid\b/i.test(agent) ? 'Android'
            : 'Móvil'));
  }
  return /Windows/i.test(agent) ? 'Windows'
    : /Macintosh|Mac OS/i.test(agent) ? 'macOS'
      : /Linux/i.test(agent) ? 'Linux'
        : 'Escritorio';
}

function getLocalMachinePlaybackDeviceName(socket) {
  const address = `${socket.handshake.address || ''}`.toLowerCase().replace(/^::ffff:/, '');
  if (!['127.0.0.1', '::1'].includes(address)) return '';
  try {
    const originHostname = new URL(socket.handshake.headers.origin).hostname.toLowerCase();
    if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(originHostname)) return '';
    return normalizePlaybackDeviceName(getMachineHostname());
  } catch {
    return '';
  }
}

function inferPlaybackDeviceType(deviceType, userAgent) {
  if (['mobile', 'desktop'].includes(deviceType)) return deviceType;
  return /android|iphone|ipad|ipod|mobile/i.test(typeof userAgent === 'string' ? userAgent : '')
    ? 'mobile'
    : 'desktop';
}

function removeListenTogetherQueueSession(sessionId, notify = true) {
  const session = listenTogetherQueueSessions.get(sessionId);
  if (!session) return;
  if (session.jamRequestTimer) clearTimeout(session.jamRequestTimer);
  if (session.disconnectTimer) clearTimeout(session.disconnectTimer);
  listenTogetherQueueSessions.delete(sessionId);
  if (listenTogetherQueueSessionByUser.get(session.hostId) === sessionId) {
    listenTogetherQueueSessionByUser.delete(session.hostId);
  }
  if (listenTogetherQueueSessionByUser.get(session.followerId) === sessionId) {
    listenTogetherQueueSessionByUser.delete(session.followerId);
  }
  if (notify) {
    realtimeIo?.to(session.room).emit('listenTogetherQueueSessionEnded', { sessionId });
  }
}

function emitUserStatsChanged(userId) {
  if (!userId || !realtimeIo) return;
  const normalizedUserId = String(userId);
  realtimeIo.to(`user:${normalizedUserId}`).emit('userStatsChanged', { userId: normalizedUserId });
  User.findById(userId).select('friends').lean()
    .then(user => {
      for (const friendId of user?.friends || []) {
        realtimeIo?.to(`user:${friendId}`).emit('userStatsChanged', { userId: normalizedUserId });
      }
    })
    .catch(error => console.error('No se pudieron notificar las estadísticas actualizadas:', error));
}

function emitUserHistoryChanged(user) {
  if (!user || !realtimeIo) return;
  const userId = String(user._id);
  const payload = {
    userId,
    lastPlayedHistory: user.lastPlayedHistory || []
  };
  realtimeIo.to(`user:${userId}`).emit('userHistoryChanged', payload);
  for (const friendId of user.friends || []) {
    realtimeIo.to(`user:${friendId}`).emit('userHistoryChanged', payload);
  }
}

function emitUserChanged(userId) {
  if (userId) realtimeIo?.to(`user:${userId}`).emit('userChanged', { userId: String(userId) });
}

function emitAdminUsersChanged() {
  realtimeIo?.to('admins').emit('adminUsersChanged');
}

function getOAuthClient() {
  const credentialsPath = path.resolve(process.cwd(), 'oauth-credentials.json');
  const tokenPath = path.resolve(process.cwd(), 'token.json');
  const credentialsContent = process.env.GOOGLE_OAUTH_CREDENTIALS_JSON
    || (fs.existsSync(credentialsPath) && fs.readFileSync(credentialsPath, 'utf-8'));
  const tokenContent = process.env.GOOGLE_OAUTH_TOKEN_JSON
    || (fs.existsSync(tokenPath) && fs.readFileSync(tokenPath, 'utf-8'));

  if (!credentialsContent || !tokenContent) {
    return null;
  }
  const credentials = JSON.parse(credentialsContent);
  const { client_secret, client_id, redirect_uris } = credentials.installed || credentials.web;

  const oAuth2Client = new google.auth.OAuth2(
    client_id,
    client_secret,
    redirect_uris[0] || 'http://localhost:3000'
  );
  
  const token = JSON.parse(tokenContent);
  oAuth2Client.setCredentials(token);
  return oAuth2Client;
}

const oauthClient = getOAuthClient();
const drive = google.drive({ version: 'v3', auth: oauthClient });
const upload = multer({ storage: multer.memoryStorage() });
async function verifyDiscordCoverUrl(imageUrl) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(imageUrl, {
      headers: { Range: 'bytes=0-0' },
      signal: controller.signal
    });
    const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() || '';
    const finalUrl = new URL(response.url);
    await response.body?.cancel();
    if (!response.ok) {
      throw new Error(`la URL de portada respondió HTTP ${response.status} desde ${finalUrl.host}`);
    }
    if (finalUrl.protocol !== 'https:') {
      throw new Error(`la URL de portada redirigió a un destino no HTTPS (${finalUrl.host})`);
    }
    if (!contentType.startsWith('image/')) {
      throw new Error(`la URL de portada respondió "${contentType || 'sin Content-Type'}" desde ${finalUrl.host}`);
    }
    console.info(
      `Discord portada accesible (HTTP ${response.status}, ${contentType}, destino HTTPS ${finalUrl.host}).`
    );
  } finally {
    clearTimeout(timeout);
  }
}

function escapeDriveQueryValue(value = '') {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'");
}

async function findExistingDriveFileByName(fileName, mimeType = null) {
  if (!drive || !process.env.DRIVE_FOLDER_ID || !fileName) return null;

  const cleanName = String(fileName).trim();
  if (!cleanName) return null;

  const baseQuery = `'${process.env.DRIVE_FOLDER_ID}' in parents and name = '${escapeDriveQueryValue(cleanName)}' and trashed = false`;
  const query = mimeType ? `${baseQuery} and mimeType = '${escapeDriveQueryValue(mimeType)}'` : baseQuery;

  try {
    const { data } = await drive.files.list({
      q: query,
      pageSize: 10,
      fields: 'files(id, name, webContentLink, mimeType)',
      supportsAllDrives: true,
      includeItemsFromAllDrives: true
    });

    const existingFile = data.files && data.files.length > 0 ? data.files[0] : null;
    if (!existingFile) return null;

    if (existingFile.webContentLink) return existingFile;

    const { data: freshFile } = await drive.files.get({
      fileId: existingFile.id,
      fields: 'id, name, webContentLink, mimeType',
      supportsAllDrives: true
    });

    return freshFile || existingFile;
  } catch (error) {
    console.error('Error buscando archivo en Google Drive:', {
      message: error.message,
      code: error.code,
      status: error.response?.status,
      googleReason: error.response?.data?.error?.errors?.[0]?.reason
    });
    return null;
  }
}

async function uploadToDrive(fileObject) {
  if (!fileObject || !fileObject.originalname) {
    throw new Error('No se recibió un archivo válido para subir a Drive.');
  }

  const existingFile = await findExistingDriveFileByName(fileObject.originalname, fileObject.mimetype);
  if (existingFile?.webContentLink) {
    return existingFile.webContentLink;
  }

  const bufferStream = new (await import('stream')).PassThrough();
  bufferStream.end(fileObject.buffer);
  
  const { data } = await drive.files.create({
    media: { mimeType: fileObject.mimetype, body: bufferStream },
    requestBody: { name: fileObject.originalname, parents: [process.env.DRIVE_FOLDER_ID] },
    fields: 'id, webContentLink' 
  });
  
  await drive.permissions.create({
    fileId: data.id,
    requestBody: { role: 'reader', type: 'anyone' }
  });
  
  return data.webContentLink;
}

function getSpotifyPlaylistImageKey(imageUrl) {
  if (typeof imageUrl !== 'string' || !imageUrl) return '';
  try {
    const parsedUrl = new URL(imageUrl);
    if (
      parsedUrl.protocol !== 'https:'
      || (parsedUrl.hostname !== 'i.scdn.co' && !parsedUrl.hostname.endsWith('.spotifycdn.com'))
      || parsedUrl.username
      || parsedUrl.password
      || (parsedUrl.port && parsedUrl.port !== '443')
      || !parsedUrl.pathname.startsWith('/image/')
    ) return '';
    return parsedUrl.pathname.slice(0, 500);
  } catch {
    return '';
  }
}

function getSpotifyPlaylistImageUrl(imageUrl) {
  if (!getSpotifyPlaylistImageKey(imageUrl)) return '';
  return new URL(imageUrl).toString().slice(0, 2048);
}

async function persistSpotifyPlaylistImage(playlistId, imageUrl) {
  const imageKey = getSpotifyPlaylistImageKey(imageUrl);
  if (!imageKey) {
    const error = new Error('Spotify no devolvió una URL de portada válida.');
    error.statusCode = 502;
    throw error;
  }
  const response = await axios.get(imageUrl, {
    responseType: 'arraybuffer',
    maxContentLength: 5 * 1024 * 1024,
    maxBodyLength: 5 * 1024 * 1024,
    maxRedirects: 0,
    timeout: 15000
  });
  const mimeType = String(response.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const extension = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif'
  }[mimeType];
  if (!extension) {
    const error = new Error('Spotify no devolvió una portada en un formato de imagen admitido.');
    error.statusCode = 502;
    throw error;
  }
  const buffer = Buffer.from(response.data);
  const digest = createHash('sha256').update(buffer).digest('hex');
  const photo = await uploadToDrive({
    originalname: `spotify-playlist-${playlistId}-${digest}.${extension}`,
    mimetype: mimeType,
    buffer,
    size: buffer.length
  });
  if (!photo) {
    const error = new Error('Google Drive no devolvió una URL para la portada de Spotify.');
    error.statusCode = 502;
    throw error;
  }
  return photo;
}

async function saveMp3Locally(title, buffer, requestedName = '', outputDirectory) {
  const mp3Directory = outputDirectory || path.resolve(process.cwd(), 'public/mp3');
  await fs.promises.mkdir(mp3Directory, { recursive: true });

  const safeTitle = (requestedName || title || 'audio-youtube')
    .replace(/\.mp3$/i, '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100) || 'audio-youtube';
  const fileName = `${safeTitle}-${Date.now()}.mp3`;
  const filePath = path.join(mp3Directory, fileName);

  await fs.promises.writeFile(filePath, buffer);
  return { fileName, filePath: outputDirectory ? filePath : `/mp3/${fileName}` };
}

function sanitizeAudioFileName(requestedName, fallbackName, extension = '.mp3') {
  const safeName = (requestedName || fallbackName || 'audio')
    .replace(/\.[a-z0-9]+$/i, '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100) || 'audio';
  return `${safeName}${extension}`;
}

function extractDriveId(url) {
  if (!url) return url;
  const rawUrl = String(url);
  try {
    const parsedUrl = new URL(rawUrl);
    const isDriveHost = /(^|\.)drive\.google\.com$/i.test(parsedUrl.hostname)
      || /(^|\.)drive\.usercontent\.google\.com$/i.test(parsedUrl.hostname);
    if (isDriveHost) {
      const fileId = parsedUrl.searchParams.get('id')
        || parsedUrl.pathname.match(/\/d\/([\w-]+)/)?.[1];
      if (fileId && /^[\w-]{25,}$/.test(fileId)) return fileId;
    }
  } catch {
    // Keep supporting legacy values that are not absolute URLs.
  }
  const match = rawUrl.match(/[-\w]{25,}/);
  return match ? match[0] : url;
}

function isValidYoutubeUrl(value) {
  if (!value || typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^www\./, '').toLowerCase();
    return host === 'youtube.com' || host === 'm.youtube.com' || host === 'youtu.be';
  } catch {
    return false;
  }
}

function convertAudioStreamToMp3(inputStream) {
  if (!ffmpegPath) {
    return Promise.reject(new Error('FFmpeg no está disponible en este entorno.'));
  }

  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(ffmpegPath, [
      '-hide_banner',
      '-loglevel', 'error',
      '-i', 'pipe:0',
      '-vn',
      '-codec:a', 'libmp3lame',
      '-b:a', '192k',
      '-f', 'mp3',
      'pipe:1'
    ]);
    const outputChunks = [];
    const errorChunks = [];

    ffmpeg.stdout.on('data', chunk => outputChunks.push(chunk));
    ffmpeg.stderr.on('data', chunk => errorChunks.push(chunk));
    ffmpeg.on('error', error => {
      reject(error);
    });
    ffmpeg.on('close', code => {
      if (code !== 0) {
        const details = Buffer.concat(errorChunks).toString('utf8').trim();
        reject(new Error(details || `FFmpeg terminó con código ${code}.`));
        return;
      }
      resolve(Buffer.concat(outputChunks));
    });

    ffmpeg.stdin.on('error', error => {
      if (error.code !== 'EPIPE') reject(error);
    });
    inputStream.on('error', reject);
    inputStream.pipe(ffmpeg.stdin);
  });
}

function convertAudioToMp3(inputBuffer) {
  return convertAudioStreamToMp3(Readable.from([inputBuffer]));
}

async function downloadWithYtDlp(ytLink, onProgress = () => {}) {
  const temporaryDirectory = path.resolve(process.cwd(), 'tmp');
  await fs.promises.mkdir(temporaryDirectory, { recursive: true });
  const temporaryInput = path.join(temporaryDirectory, `youtube-${Date.now()}.%(ext)s`);

  try {
    const ytDlpOptions = {
      output: temporaryInput,
      format: 'bestaudio[abr<=128]/bestaudio[ext=m4a]/bestaudio/best',
      concurrentFragments: 8,
      httpChunkSize: '1M',
      noPlaylist: true,
      noWarnings: true,
      noColor: true,
      ignoreConfig: true,
      progress: true,
      newline: true,
      progressTemplate: 'download:AMGC_YTDLP_PROGRESS:%(progress._percent_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s',
      noCheckCertificates: true,
      print: 'after_move:%(title)s',
      addHeader: 'referer:https://www.youtube.com/'
    };

    if (process.env.YOUTUBE_COOKIES_FILE) {
      ytDlpOptions.cookiefile = process.env.YOUTUBE_COOKIES_FILE;
    }

    const subprocess = youtubedl.exec(ytLink, ytDlpOptions);
    let lastPercent = -1;
    let lastDownloadedBytes = -1;
    const reportProgressLine = line => {
      const progress = parseYtDlpDownloadProgress(line);
      if (!progress) return;
      const hasNewByteCount = progress.downloadedBytes !== null
        && progress.downloadedBytes > lastDownloadedBytes;
      const hasNewPercent = progress.percent !== null && progress.percent > lastPercent;
      if (!hasNewByteCount && !hasNewPercent) return;
      if (progress.downloadedBytes !== null) lastDownloadedBytes = progress.downloadedBytes;
      if (progress.percent !== null) lastPercent = Math.max(lastPercent, progress.percent);
      onProgress({ phase: 'download', ...progress });
    };
    const createProgressStreamObserver = stream => {
      let buffer = '';
      stream.on('data', chunk => {
        buffer += chunk.toString();
        const lines = buffer.split(/\r\n|\n|\r/);
        buffer = lines.pop() || '';
        lines.forEach(reportProgressLine);
      });
      return () => reportProgressLine(buffer);
    };
    const flushStdoutProgress = createProgressStreamObserver(subprocess.stdout);
    const flushStderrProgress = createProgressStreamObserver(subprocess.stderr);
    const result = await subprocess;
    flushStdoutProgress();
    flushStderrProgress();
    const output = result.stdout;

    const downloadedFiles = await fs.promises.readdir(temporaryDirectory);
    const inputFileName = downloadedFiles
      .filter(fileName => fileName.startsWith(path.basename(temporaryInput).split('.%')[0]))
      .sort()
      .pop();

    if (!inputFileName) throw new Error('yt-dlp no generó el archivo de audio.');
    const inputFilePath = path.join(temporaryDirectory, inputFileName);
    const inputBuffer = await fs.promises.readFile(inputFilePath);
    const title = String(output || 'audio').trim().split(/\r?\n/).pop() || 'audio';

    onProgress({ phase: 'processing', percent: 100 });
    const buffer = await convertAudioToMp3(inputBuffer);
    onProgress({ phase: 'processing', percent: 100, audioSizeBytes: buffer.length });
    return { title, buffer, inputFilePath };
  } finally {
    const temporaryFiles = await fs.promises.readdir(temporaryDirectory).catch(() => []);
    await Promise.all(
      temporaryFiles
        .filter(fileName => fileName.startsWith(path.basename(temporaryInput).split('.%')[0]))
        .map(fileName => fs.promises.rm(path.join(temporaryDirectory, fileName), { force: true }))
    );
  }
}

async function downloadYoutubeAudio(ytLink, onProgress = () => {}) {
  try {
    return await downloadWithYtDlp(ytLink, onProgress);
  } catch (ytDlpError) {
    const requestSource = desktopDownloaderOnly ? 'este equipo' : 'el servidor alojado';
    if (/429|too many requests|rate limit/i.test(ytDlpError.message || '')) {
      const error = new Error(
        `YouTube limitó temporalmente las solicitudes desde la IP de ${requestSource}. Abre cmd y ejecuta "ipconfig /flushdns", si no funciona, espera.`
      );
      error.statusCode = 429;
      throw error;
    }
    try {
      const info = await ytdl.getInfo(ytLink);
      const audioStream = ytdl.downloadFromInfo(info, {
        quality: 'highestaudio',
        filter: 'audioonly'
      });
      audioStream.on('progress', (_chunkLength, downloadedBytes, totalBytes) => {
        if (totalBytes > 0) {
          onProgress({
            phase: 'download',
            percent: Math.min(100, (downloadedBytes / totalBytes) * 100),
            downloadedBytes,
            totalBytes
          });
        }
      });
      audioStream.once('end', () => onProgress({ phase: 'processing', percent: 100 }));
      const buffer = await convertAudioStreamToMp3(audioStream);
      onProgress({ phase: 'processing', percent: 100, audioSizeBytes: buffer.length });
      return {
        title: info.videoDetails.title || 'audio',
        buffer
      };
    } catch (fallbackError) {
      const message = fallbackError?.message || 'El enlace no pudo ser procesado por YouTube.';
      if (/429|too many requests|rate limit/i.test(`${ytDlpError.message} ${message}`)) {
        const error = new Error(
          `YouTube limitó temporalmente las solicitudes desde la IP de ${requestSource}. Abre cmd y ejecuta "ipconfig /flushdns", si no funciona, espera.`
        );
        error.statusCode = 429;
        throw error;
      }
      throw new Error(message);
    }
  }
}

function isAuthorizedDesktopRequest(req) {
  const remoteAddress = req.socket.remoteAddress || '';
  const isLoopback = remoteAddress === '127.0.0.1'
    || remoteAddress === '::1'
    || remoteAddress === '::ffff:127.0.0.1';
  const expectedKey = process.env.amgc_DESKTOP_DOWNLOAD_KEY || '';
  const receivedKey = req.get('x-desktop-download-key') || req.query.key || '';
  const expectedKeyBuffer = Buffer.from(expectedKey);
  const receivedKeyBuffer = Buffer.from(String(receivedKey));
  const hasValidKey = expectedKeyBuffer.length > 0
    && expectedKeyBuffer.length === receivedKeyBuffer.length
    && timingSafeEqual(expectedKeyBuffer, receivedKeyBuffer);

  return desktopDownloaderOnly && isLoopback && hasValidKey;
}

app.post('/desktop/yt-download', async (req, res) => {
  if (!isAuthorizedDesktopRequest(req)) {
    return res.sendStatus(404);
  }

  try {
    const { ytLink, fileName, saveLocally } = req.body;
    if (!isValidYoutubeUrl(ytLink)) {
      return res.status(400).json({ error: 'El enlace de YouTube no es válido.' });
    }
    const progressId = req.body.progressId;
    if (progressId !== undefined && (
      typeof progressId !== 'string'
      || !/^[a-zA-Z0-9_-]{1,100}$/.test(progressId)
    )) {
      return res.status(400).json({ error: 'El identificador de progreso no es válido.' });
    }
    const onProgress = progressId
      ? progress => {
        if (desktopDownloaderOnly && process.stdout.writable) {
          process.stdout.write(`AMGC_DESKTOP_YT_PROGRESS:${JSON.stringify({
            requestId: progressId,
            ...progress
          })}\n`);
        }
      }
      : undefined;
    const { title, buffer } = await downloadYoutubeAudio(ytLink, onProgress);
    if (saveLocally !== true) {
      res.set('Content-Type', 'audio/mpeg');
      res.set('X-Amgc-Audio-Title', encodeURIComponent(title));
      res.set('Content-Length', String(buffer.length));
      return res.send(buffer);
    }
    const localFile = await saveMp3Locally(
      title,
      buffer,
      fileName,
      process.env.amgc_DESKTOP_DOWNLOAD_DIRECTORY
    );
    res.json({
      title,
      fileName: localFile.fileName,
      path: localFile.filePath,
      audioSizeBytes: buffer.length
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ error: error.message });
  }
});

app.get('/desktop/media/:fileId', async (req, res) => {
  if (!isAuthorizedDesktopRequest(req)) return res.sendStatus(404);

  const { fileId } = req.params;
  if (!/^[\w-]{25,}$/.test(fileId)) {
    return res.status(400).json({ error: 'El archivo multimedia no es válido.' });
  }

  const useThumbnail = req.query.thumbnail === '1';
  const isAudioRequest = req.query.mediaType === 'audio';
  const cacheAudio = isAudioRequest && req.query.cacheAudio === '1';
  const mediaCacheDirectory = path.join(process.cwd(), 'media-cache');
  const cachedAudioPath = path.join(mediaCacheDirectory, `${fileId}.mp3`);
  const maxCachedAudioBytes = 1024 * 1024 * 1024;
  const audioCacheLifetimeMs = 30 * 24 * 60 * 60 * 1000;

  if (cacheAudio && !useThumbnail) {
    try {
      const cachedAudio = await fs.promises.stat(cachedAudioPath);
      if (cachedAudio.isFile()
        && cachedAudio.size > 0
        && cachedAudio.size <= maxCachedAudioBytes
        && Date.now() - cachedAudio.mtimeMs <= audioCacheLifetimeMs) {
        const rangeMatch = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
        let start = 0;
        let end = cachedAudio.size - 1;
        if (rangeMatch) {
          if (!rangeMatch[1] && !rangeMatch[2]) {
            return res.status(416).set('Content-Range', `bytes */${cachedAudio.size}`).end();
          }
          if (!rangeMatch[1]) {
            const suffixLength = Number(rangeMatch[2]);
            if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
              return res.status(416).set('Content-Range', `bytes */${cachedAudio.size}`).end();
            }
            start = Math.max(0, cachedAudio.size - suffixLength);
          } else {
            start = Number(rangeMatch[1]);
            end = rangeMatch[2] ? Math.min(Number(rangeMatch[2]), end) : end;
          }
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
            || start < 0 || start >= cachedAudio.size || end < start) {
            return res.status(416).set('Content-Range', `bytes */${cachedAudio.size}`).end();
          }
          res.status(206);
          res.setHeader('Content-Range', `bytes ${start}-${end}/${cachedAudio.size}`);
        } else {
          res.status(200);
        }
        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Content-Length', String(end - start + 1));
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
        void fs.promises.utimes(cachedAudioPath, new Date(), cachedAudio.mtime).catch(error => {
          console.warn('No se pudo actualizar el acceso de la caché de audio.', error);
        });
        const cachedStream = fs.createReadStream(cachedAudioPath, { start, end });
        cachedStream.on('error', error => {
          console.error('No se pudo leer un MP3 de la caché local.', { fileId, message: error.message });
          if (!res.headersSent) res.status(500).end();
          else res.destroy(error);
        });
        cachedStream.pipe(res);
        return;
      }
      if (cachedAudio.isFile()) {
        await fs.promises.rm(cachedAudioPath, { force: true });
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        console.warn('No se pudo consultar la caché local de audio.', { fileId, message: error.message });
      }
    }
  }

  const headers = {};
  if (!useThumbnail && req.headers.range) headers.Range = req.headers.range;
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const urls = useThumbnail
      ? [
        `https://drive.google.com/thumbnail?id=${encodeURIComponent(fileId)}&sz=w160`,
        `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`
      ]
      : [`https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`];
    let response;
    let contentType = '';
    for (const url of urls) {
      response = await fetch(url, { headers, signal: controller.signal });
      contentType = response.headers.get('content-type') || 'application/octet-stream';
      if (isAudioRequest
        && contentType.split(';', 1)[0].trim().toLowerCase() === 'application/octet-stream') {
        contentType = 'audio/mpeg';
      }
      if (response.ok
        && !contentType.includes('text/html')
        && (!useThumbnail || contentType.startsWith('image/'))) break;
      await response.body?.cancel();
    }

    if (!response?.ok || contentType.includes('text/html')) {
      console.error('Google Drive no devolvió un archivo multimedia reproducible.', {
        fileId,
        status: response?.status,
        contentType
      });
      return res.status(response?.ok ? 502 : response?.status || 502).json({
        error: 'No se pudo obtener el archivo público desde Google Drive.'
      });
    }

    res.setHeader('Content-Type', contentType);
    for (const header of ['content-length', 'content-range']) {
      const value = response.headers.get(header);
      if (value) res.setHeader(header, value);
    }
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', useThumbnail ? 'public, max-age=2592000, immutable' : 'public, max-age=86400');
    res.status(response.status);
    const mediaStream = Readable.fromWeb(response.body);
    mediaStream.on('error', error => {
      if (error.name === 'AbortError') return;
      console.error('Se interrumpió la transmisión multimedia desde Google Drive.', { fileId, message: error.message });
      if (!res.headersSent) res.status(502).end();
      else res.destroy();
    });
    const contentRangeMatch = response.headers.get('content-range')
      ?.match(/^bytes 0-(\d+)\/(\d+)$/);
    const isCompleteAudio = cacheAudio
      && !useThumbnail
      && contentType.startsWith('audio/')
      && (response.status === 200
        || (contentRangeMatch && Number(contentRangeMatch[1]) + 1 === Number(contentRangeMatch[2])));

    if (!isCompleteAudio) {
      mediaStream.pipe(res);
      return;
    }

    await fs.promises.mkdir(mediaCacheDirectory, { recursive: true });
    const temporaryAudioPath = path.join(
      mediaCacheDirectory,
      `${fileId}.${randomBytes(8).toString('hex')}.tmp`
    );
    const cacheStream = fs.createWriteStream(temporaryAudioPath, { flags: 'wx' });
    let cacheWriteFailed = false;
    cacheStream.on('error', error => {
      cacheWriteFailed = true;
      console.warn('No se pudo guardar el MP3 en la caché local.', { fileId, message: error.message });
      void fs.promises.rm(temporaryAudioPath, { force: true }).catch(cleanupError => {
        console.warn('No se pudo eliminar un archivo temporal de caché.', cleanupError);
      });
    });
    cacheStream.on('finish', async () => {
      if (cacheWriteFailed) return;
      try {
        const cachedAudio = await fs.promises.stat(temporaryAudioPath);
        if (cachedAudio.size === 0 || cachedAudio.size > maxCachedAudioBytes) {
          await fs.promises.rm(temporaryAudioPath, { force: true });
          return;
        }
        try {
          await fs.promises.rename(temporaryAudioPath, cachedAudioPath);
        } catch (error) {
          if (error.code !== 'EEXIST' && error.code !== 'EPERM') throw error;
          await fs.promises.rm(temporaryAudioPath, { force: true });
        }
        const entries = await fs.promises.readdir(mediaCacheDirectory, { withFileTypes: true });
        const audioFiles = await Promise.all(entries
          .filter(entry => entry.isFile() && entry.name.endsWith('.mp3'))
          .map(async entry => {
            const filePath = path.join(mediaCacheDirectory, entry.name);
            const stat = await fs.promises.stat(filePath);
            return { filePath, size: stat.size, accessedAt: stat.atimeMs };
          }));
        let totalBytes = audioFiles.reduce((total, file) => total + file.size, 0);
        for (const file of audioFiles.sort((left, right) => left.accessedAt - right.accessedAt)) {
          if (totalBytes <= maxCachedAudioBytes) break;
          await fs.promises.rm(file.filePath, { force: true });
          totalBytes -= file.size;
        }
      } catch (error) {
        console.warn('No se pudo completar la caché local del MP3.', { fileId, message: error.message });
        await fs.promises.rm(temporaryAudioPath, { force: true }).catch(cleanupError => {
          console.warn('No se pudo eliminar un archivo temporal de caché.', cleanupError);
        });
      }
    });
    mediaStream.on('error', () => {
      cacheStream.destroy();
      void fs.promises.rm(temporaryAudioPath, { force: true }).catch(cleanupError => {
        console.warn('No se pudo eliminar un MP3 incompleto de la caché.', cleanupError);
      });
    });
    mediaStream.pipe(res);
    mediaStream.pipe(cacheStream);
  } catch (error) {
    if (error.name !== 'AbortError') {
      console.error('No se pudo descargar el archivo público desde Google Drive.', {
        fileId,
        message: error.message
      });
      if (!res.headersSent) {
        res.status(502).json({ error: 'No se pudo obtener el archivo público desde Google Drive.' });
      }
    }
  }
});

if (desktopDownloaderOnly) {
  app.use((_req, res) => res.sendStatus(404));
}

app.post('/api/auth/register', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Usuario y contraseña requeridos' });
    if (!await authorizePermission(res, req.user, 'manage_users')) return;
    if (String(password).length < 8 || String(password).length > 128) {
      return res.status(400).json({ error: 'La contraseña debe tener entre 8 y 128 caracteres.' });
    }

    const existing = await User.findOne({ username });
    if (existing) return res.status(400).json({ error: 'El nombre de usuario ya existe' });

    const user = new User({
      username: String(username).trim(),
      password: await hashPassword(String(password)),
      isAdmin: false,
      permissions: ['user'],
      isOnline: false
    });

    await user.save();
    emitAdminUsersChanged();
    res.json({
      _id: user._id,
      username: user.username,
      isAdmin: user.isAdmin,
      permissions: user.permissions,
      settings: user.settings,
      savedPlaylists: user.savedPlaylists || [],
      profilePhoto: user.profilePhoto && user.profilePhoto.includes('drive.google.com')
        ? `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(user.profilePhoto)}`
        : user.profilePhoto || ''
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!passwordMigrationComplete) {
      return res.status(503).json({ error: 'La base de datos aún está preparando las credenciales seguras. Intenta nuevamente.' });
    }
    const user = await User.findOne({ username: String(username || '').trim() }).select('+password');
    if (!user || !(await bcrypt.compare(String(password || ''), user.password))) {
      return res.status(401).json({ error: 'Credenciales inválidas/Cuenta inexistente. Pidele acceso a un administrador.' });
    }

    user.isOnline = true;
    user.lastActive = new Date();
    await user.save();

    res.json({
      token: createAccessToken(user, jwtSecret, req.get('x-amgc-client') === 'desktop'),
      _id: user._id,
      username: user.username,
      isAdmin: user.isAdmin,
      permissions: user.permissions,
      settings: user.settings,
      savedPlaylists: user.savedPlaylists || [],
      lastPlayed: user.lastPlayed,
      lastPlayedHistory: user.lastPlayedHistory || [],
      profilePhoto: user.profilePhoto && user.profilePhoto.includes('drive.google.com')
        ? `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(user.profilePhoto)}`
        : user.profilePhoto || ''
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/desktop-session/refresh', async (req, res) => {
  if (req.get('x-amgc-client') !== 'desktop') {
    return res.status(403).json({ error: 'Esta renovación solo está disponible en la aplicación de escritorio.' });
  }
  const authorization = req.get('authorization') || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (!token) return res.status(401).json({ error: 'No hay una sesión guardada para renovar.' });

  try {
    const payload = verifyDesktopTokenForRefresh(token, jwtSecret);
    const userId = normalizeUserId(payload.sub);
    if (!userId || !isValidObjectId(userId)) {
      return res.status(401).json({ error: 'La sesión guardada no es válida.' });
    }
    const user = await User.findById(userId);
    if (!user) return res.status(401).json({ error: 'La cuenta asociada a esta sesión ya no existe.' });
    return res.json({ token: createAccessToken(user, jwtSecret, true) });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      return res.status(401).json({ error: 'La sesión guardada no es válida.' });
    }
    return res.status(500).json({ error: error.message });
  }
});

app.get('/api/auth/me', async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select('-password');
    const userData = user.toObject();
    if (userData.profilePhoto && userData.profilePhoto.includes('drive.google.com')) {
      userData.profilePhoto = `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(userData.profilePhoto)}`;
    }
    res.json(userData);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users/:id/profile-photo', upload.single('photo'), async (req, res) => {
  try {
    if (String(req.params.id) !== String(req.user._id)) {
      return res.status(403).json({ error: 'Solo puedes cambiar tu propia foto de perfil.' });
    }
    if (!req.file) return res.status(400).json({ error: 'Falta la foto de perfil' });
    const profilePhoto = await uploadToDrive(req.file);
    const user = await User.findByIdAndUpdate(
      req.params.id,
      { profilePhoto },
      { returnDocument: 'after' }
    ).select('-password');
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });
    const userData = user.toObject();
    if (userData.profilePhoto && userData.profilePhoto.includes('drive.google.com')) {
      userData.profilePhoto = `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(userData.profilePhoto)}`;
    }
    emitUserChanged(user._id);
    realtimeIo?.to(`user:${user._id}`).emit('friendsChanged');
    for (const friendId of user.friends || []) {
      realtimeIo?.to(`user:${friendId}`).emit('friendsChanged');
    }
    res.json(userData);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/users', async (req, res) => {
  try {
    if (!await authorizePermission(res, req.user, 'manage_users')) return;
    const users = await User.find().select('-password').sort({ username: 1 }).lean();
    res.json(users.map(user => {
      if (user.profilePhoto?.includes('drive.google.com')) {
        user.profilePhoto = `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(user.profilePhoto)}`;
      }
      return user;
    }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/users/presence-summary', async (req, res) => {
  try {
    const presenceCutoff = new Date(Date.now() - 2 * 60 * 1000);
    const activeSocketUserIds = new Set(
      [...(realtimeIo?.sockets?.sockets?.values() || [])]
        .map(socket => socket.data.userId)
        .filter(Boolean)
        .map(String)
    );
    const canManageUsers = Boolean(req.user.isAdmin || req.user.permissions?.includes('manage_users'));
    let users;
    if (canManageUsers) {
      users = await User.find().select('_id username isOnline lastActive').lean();
    } else {
      const actor = await User.findById(req.user._id).select('friends').lean();
      const visibleUserIds = [req.user._id, ...(actor?.friends || [])];
      users = await User.find({ _id: { $in: visibleUserIds } })
        .select('_id username isOnline lastActive')
        .lean();
    }
    const onlineUsers = users.filter(user => (
      activeSocketUserIds.has(String(user._id))
      || (
        user.isOnline === true
        && user.lastActive
        && new Date(user.lastActive) >= presenceCutoff
      )
    ));
    res.json({
      onlineCount: onlineUsers.length,
      onlineUsers: onlineUsers.map(user => ({
        _id: user._id,
        username: user.username,
        lastActive: user.lastActive
      }))
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/users', async (req, res) => {
  try {
    const { username, password, isAdmin, permissions } = req.body;
    if (!await authorizePermission(res, req.user, 'manage_users')) return;
    if (!username || !password) {
      return res.status(400).json({ error: 'Usuario y contraseña requeridos' });
    }
    if (String(password).length < 8 || String(password).length > 128) {
      return res.status(400).json({ error: 'La contraseña debe tener entre 8 y 128 caracteres.' });
    }

    const existing = await User.findOne({ username });
    if (existing) {
      return res.status(400).json({ error: 'El nombre de usuario ya existe' });
    }

    const user = new User({
      username,
      password: await hashPassword(String(password)),
      isAdmin: Boolean(isAdmin),
      permissions: Boolean(isAdmin) || (Array.isArray(permissions) && permissions.includes('admin'))
        ? ALL_USER_PERMISSIONS
        : (Array.isArray(permissions) && permissions.length ? permissions : ['user']),
      isOnline: true,
      lastActive: new Date()
    });

    await user.save();
    emitAdminUsersChanged();
    res.json({
      _id: user._id,
      username: user.username,
      isAdmin: user.isAdmin,
      permissions: user.permissions,
      settings: user.settings,
      lastActive: user.lastActive
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/users/:id', async (req, res) => {
  try {
    const { username, password, isAdmin, permissions, profilePhoto } = req.body;
    if (!await authorizePermission(res, req.user, 'manage_users')) return;
    const update = {};

    if (typeof username === 'string' && username.trim()) {
      const duplicate = await User.findOne({ username: username.trim(), _id: { $ne: req.params.id } });
      if (duplicate) return res.status(400).json({ error: 'El nombre de usuario ya existe' });
      update.username = username.trim();
    }

    if (typeof password === 'string' && password.trim()) {
      if (password.length < 8 || password.length > 128) {
        return res.status(400).json({ error: 'La contraseña debe tener entre 8 y 128 caracteres.' });
      }
      update.password = await hashPassword(password);
    }

    if (typeof isAdmin === 'boolean') {
      update.isAdmin = isAdmin;
    }

    if (Array.isArray(permissions)) {
      update.permissions = permissions.length ? permissions : ['user'];
    }
    if (typeof profilePhoto === 'string') update.profilePhoto = profilePhoto;

    if (update.isAdmin || (Array.isArray(update.permissions) && update.permissions.includes('admin'))) {
      update.permissions = ALL_USER_PERMISSIONS;
    } else if (!Array.isArray(update.permissions)) {
      update.permissions = ['user'];
    }

    const user = await User.findByIdAndUpdate(req.params.id, update, { returnDocument: 'after' }).select('-password');
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });
    const result = user.toObject();
    if (result.profilePhoto?.includes('drive.google.com')) {
      result.profilePhoto = `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(result.profilePhoto)}`;
    }
    emitUserChanged(user._id);
    realtimeIo?.to(`user:${user._id}`).emit('friendsChanged');
    const updatedFriends = await User.findById(user._id).select('friends').lean();
    for (const friendId of updatedFriends?.friends || []) {
      realtimeIo?.to(`user:${friendId}`).emit('friendsChanged');
    }
    realtimeIo?.to(`user:${user._id}`).emit('accountAccessChanged');
    emitAdminUsersChanged();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/users/:id', async (req, res) => {
  try {
    if (!await authorizePermission(res, req.user, 'manage_users')) return;
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: 'Usuario no válido' });
    }
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });

    if (user.username === 'Fran') {
      return res.status(400).json({ error: 'No puedes eliminar al administrador principal.' });
    }

    const affectedFriends = await User.find({ friends: user._id }).select('_id').lean();
    const affectedPlaylists = await Playlist.find({ sharedWith: user._id }).select('id userId').lean();
    await User.findByIdAndDelete(user._id);
    await Promise.all([
      User.updateMany({ friends: user._id }, { $pull: { friends: user._id } }),
      Playlist.updateMany({ sharedWith: user._id }, { $pull: { sharedWith: user._id } }),
      PlaybackDevice.deleteMany({ userId: user._id }),
      SpotifyLikedTracksCachePage.deleteMany({ userId: user._id }),
      SpotifyLikedTracksCacheState.deleteOne({ userId: user._id })
    ]);
    realtimeIo?.to(`user:${user._id}`).emit('accountRemoved');
    for (const friend of affectedFriends) {
      realtimeIo?.to(`user:${friend._id}`).emit('friendsChanged');
    }
    for (const affectedPlaylist of affectedPlaylists) {
      if (affectedPlaylist.userId) {
        realtimeIo?.to(`user:${affectedPlaylist.userId}`).emit('playlistChanged', {
          playlistId: affectedPlaylist.id,
          changedBy: String(user._id)
        });
      }
    }
    emitAdminUsersChanged();
    res.json({ success: true, message: 'Usuario eliminado correctamente' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users/status', async (req, res) => {
  try {
    const { userId, isOnline, lastPlayed } = req.body;
    if (!userId) return res.status(400).json({ error: 'Falta userId' });

    const updateData = { lastActive: new Date() };
    if (typeof isOnline === 'boolean') {
      const activeSockets = isOnline === false && realtimeIo
        ? await realtimeIo.in(`user:${userId}`).fetchSockets()
        : [];
      if (isOnline || activeSockets.length === 0) updateData.isOnline = isOnline;
    }
    let previousUser = null;
    let shouldRecordHistory = false;
    let completedTransfer = null;
    let transferTargetSocketId = null;
    let transferAllowsIncoming = false;
    if (lastPlayed) {
      previousUser = await User.findById(userId).select('friends lastPlayed lastPlayedHistory');
      const userKey = String(userId);
      const currentPlayback = playbackStateByUser.get(userKey) || previousUser?.lastPlayed;
      const incomingDeviceId = typeof lastPlayed.deviceId === 'string' ? lastPlayed.deviceId : '';
      transferAllowsIncoming = currentPlayback?.transferPending === true
        && currentPlayback.transferTargetDeviceId === incomingDeviceId
        && typeof currentPlayback.transferId === 'string'
        && currentPlayback.transferId === lastPlayed.transferId;
      const incomingUpdatedAt = Date.parse(lastPlayed.updatedAt || '');
      const incomingClientSequence = Number.isSafeInteger(Number(lastPlayed.clientSequence))
        ? Number(lastPlayed.clientSequence)
        : 0;
      const currentClientSequence = Number.isSafeInteger(Number(currentPlayback?.clientSequence))
        ? Number(currentPlayback.clientSequence)
        : 0;
      const sameOwner = Boolean(
        currentPlayback?.deviceId
        && incomingDeviceId === currentPlayback.deviceId
      );
      const staleClientSequence = sameOwner
        && incomingClientSequence > 0
        && currentClientSequence > 0
        && incomingClientSequence < currentClientSequence;
      const nonOwnerUpdate = Boolean(
        currentPlayback?.deviceId
        && incomingDeviceId
        && incomingDeviceId !== currentPlayback.deviceId
        && currentPlayback.transferPending !== true
      );
      const staleOwnerUpdate = Boolean(
        currentPlayback?.sourceUpdatedAt
        && Number.isFinite(incomingUpdatedAt)
        && incomingUpdatedAt < currentPlayback.sourceUpdatedAt
      );
      const shouldAcceptPlaybackUpdate = currentPlayback?.transferPending === true
        ? transferAllowsIncoming
        : (
          sameOwner
          && !staleOwnerUpdate
          && !staleClientSequence
        ) || (
          !currentPlayback?.deviceId
          && incomingDeviceId
          && !nonOwnerUpdate
        );
      if (shouldAcceptPlaybackUpdate) {
        const registeredSocket = [...(realtimeIo?.sockets?.sockets?.values() || [])].find(activeSocket => (
          activeSocket.data.userId === userKey
          && activeSocket.data.playbackDeviceId === incomingDeviceId
        ));
        if (transferAllowsIncoming) {
          completedTransfer = {
            transferId: currentPlayback.transferId,
            targetDeviceId: currentPlayback.transferTargetDeviceId
          };
          transferTargetSocketId = registeredSocket?.id || null;
        }
        const deviceType = ['mobile', 'desktop'].includes(lastPlayed.deviceType)
          ? lastPlayed.deviceType
          : registeredSocket?.data.playbackDeviceType
            || (previousUser?.lastPlayed?.deviceId === incomingDeviceId ? previousUser.lastPlayed.deviceType : 'unknown');
        const deviceName = normalizePlaybackDeviceName(lastPlayed.deviceName)
          || registeredSocket?.data.playbackDeviceName
          || (previousUser?.lastPlayed?.deviceId === incomingDeviceId
            ? normalizePlaybackDeviceName(previousUser.lastPlayed.deviceName)
            : '')
          || inferPlaybackDeviceName('', deviceType);
        const followingUserId = normalizeUserId(lastPlayed.followingUserId);
        const isFollowingFriend = followingUserId
          && followingUserId !== userKey
          && previousUser?.friends?.some(friendId => String(friendId) === followingUserId);
        const sameSong = String(previousUser?.lastPlayed?.songId || '') === String(lastPlayed.songId || '');
        const stoppedPlayback = lastPlayed.isPlaying === false;
        const lastHeardAt = stoppedPlayback
          ? lastPlayed.lastHeardAt
            || (sameSong && (
              currentPlayback?.isPlaying === true
              || previousUser?.lastPlayed?.isPlaying === true
            ) ? new Date() : null)
            || (sameSong
              ? currentPlayback?.lastHeardAt || previousUser?.lastPlayed?.lastHeardAt || previousUser?.lastPlayed?.updatedAt
              : lastPlayed.updatedAt)
          : sameSong
            ? currentPlayback?.lastHeardAt || previousUser?.lastPlayed?.lastHeardAt
            : undefined;
        const isNewSong = String(previousUser?.lastPlayed?.songId || '') !== String(lastPlayed.songId || '');
        const playbackColor = typeof lastPlayed.color === 'string' && /^#[0-9a-f]{6}$/i.test(lastPlayed.color)
          ? lastPlayed.color
          : '#ffffff';
        updateData.lastPlayed = {
          ...lastPlayed,
          playbackRevision: getNextPlaybackRevision(userKey, previousUser?.lastPlayed),
          clientSequence: incomingClientSequence,
          queueTitle: typeof lastPlayed.queueTitle === 'string'
            ? lastPlayed.queueTitle.slice(0, 100)
            : 'GENERAL',
          queuePlaylistId: typeof lastPlayed.queuePlaylistId === 'string'
            ? lastPlayed.queuePlaylistId.slice(0, 128)
            : '',
          queueIndex: Number.isInteger(Number(lastPlayed.queueIndex))
            && Number(lastPlayed.queueIndex) >= 0
            ? Number(lastPlayed.queueIndex)
            : 0,
          queueSongIds: Array.isArray(lastPlayed.queueSongIds)
            ? lastPlayed.queueSongIds
              .filter(songId => typeof songId === 'string')
              .map(songId => songId.trim().slice(0, 128))
              .filter(Boolean)
              .slice(0, 5000)
            : [],
          queueKind: lastPlayed.queueKind === 'upcoming' ? 'upcoming' : 'source',
          queueAnchorSongId: typeof lastPlayed.queueAnchorSongId === 'string'
            ? lastPlayed.queueAnchorSongId.slice(0, 128)
            : '',
          shuffle: lastPlayed.shuffle === true,
          repeatOne: lastPlayed.repeatOne === true,
          followingUserId: isFollowingFriend ? followingUserId : '',
          cover: normalizeSharedPlaybackCover(lastPlayed.cover)
            || (sameSong ? normalizeSharedPlaybackCover(previousUser?.lastPlayed?.cover) : ''),
          deviceName,
          deviceType,
          transferId: transferAllowsIncoming ? currentPlayback.transferId : lastPlayed.transferId,
          transferTargetDeviceId: '',
          transferPending: false,
          resumeAfterTransfer: false,
          resumeSourceOnTransferFailure: false,
          sourceUpdatedAt: Number.isFinite(incomingUpdatedAt) ? incomingUpdatedAt : Date.now(),
          transferRequestId: currentPlayback?.transferId
            && currentPlayback.transferId === lastPlayed.transferId
            ? currentPlayback.transferRequestId || ''
            : lastPlayed.transferRequestId || '',
          lastHeardAt,
          color: playbackColor,
          updatedAt: new Date()
        };
        const latestHistorySongId = previousUser?.lastPlayedHistory?.at(-1)?.songId;
        shouldRecordHistory = String(latestHistorySongId || '') !== String(lastPlayed.songId || '');
        if (shouldRecordHistory || !previousUser?.lastPlayedHistory?.length) {
          shouldRecordHistory = true;
          updateData.$push = {
            lastPlayedHistory: {
              $each: [{
                songId: lastPlayed.songId,
                songName: lastPlayed.songName,
                artist: lastPlayed.artist,
                cover: updateData.lastPlayed.cover,
                color: playbackColor,
                playedAt: new Date()
              }],
              $slice: -20
            }
          };
        }
        const currentTime = Number(lastPlayed.currentTime);
        const previousTime = Number(previousUser?.lastPlayed?.currentTime);
        const listeningDelta = lastPlayed.countListeningDelta !== false
          && (lastPlayed.isPlaying === true || previousUser?.lastPlayed?.isPlaying === true)
          ? Math.max(
            0,
            (Number.isFinite(currentTime) ? currentTime : 0)
              - (sameSong && !shouldRecordHistory && Number.isFinite(previousTime) ? previousTime : 0)
          )
          : 0;
        updateData.$inc = { 'stats.listeningSeconds': listeningDelta };
        if (isNewSong || shouldRecordHistory) updateData.$inc['stats.songsPlayed'] = 1;
        updateData['stats.lastPlayedAt'] = new Date();
      }
    }
    let updatedUser;
    if (updateData.lastPlayed) {
      const incomingDeviceId = String(updateData.lastPlayed.deviceId || '');
      const playbackWriteFilter = transferAllowsIncoming
        ? {
          _id: userId,
          $or: [
            {
              'lastPlayed.transferPending': true,
              'lastPlayed.transferId': completedTransfer.transferId,
              'lastPlayed.transferTargetDeviceId': completedTransfer.targetDeviceId
            },
            {
              'lastPlayed.transferPending': { $ne: true },
              'lastPlayed.transferId': completedTransfer.transferId,
              'lastPlayed.deviceId': incomingDeviceId
            }
          ]
        }
        : {
          _id: userId,
          'lastPlayed.transferPending': { $ne: true },
          $and: [
            {
              $or: [
                { 'lastPlayed.deviceId': incomingDeviceId },
                { 'lastPlayed.deviceId': { $exists: false } },
                {
                  'lastPlayed.sourceUpdatedAt': {
                    $lt: updateData.lastPlayed.sourceUpdatedAt
                  }
                }
              ]
            },
            {
              $or: [
                { 'lastPlayed.sourceUpdatedAt': { $exists: false } },
                { 'lastPlayed.sourceUpdatedAt': { $lte: updateData.lastPlayed.sourceUpdatedAt } }
              ]
            },
            {
              $or: [
                { 'lastPlayed.playbackRevision': { $exists: false } },
                { 'lastPlayed.playbackRevision': { $lt: updateData.lastPlayed.playbackRevision } }
              ]
            }
          ]
        };
      updatedUser = await User.findOneAndUpdate(playbackWriteFilter, updateData, {
        returnDocument: 'after'
      }).select('friends isOnline lastActive lastPlayedHistory').lean();
      if (!updatedUser) {
        const presenceUpdate = { lastActive: updateData.lastActive };
        if (typeof updateData.isOnline === 'boolean') presenceUpdate.isOnline = updateData.isOnline;
        updatedUser = await User.findByIdAndUpdate(userId, presenceUpdate, {
          returnDocument: 'after'
        }).select('friends isOnline lastActive lastPlayedHistory').lean();
        delete updateData.lastPlayed;
        delete updateData.$inc;
        delete updateData.$push;
        delete updateData['stats.lastPlayedAt'];
        completedTransfer = null;
        shouldRecordHistory = false;
        const userKey = String(userId);
        const persistedPlayback = (await User.findById(userId).select('lastPlayed').lean())?.lastPlayed;
        const cachedPlayback = playbackStateByUser.get(userKey);
        const authoritativePlayback = shouldPreferPersistedPlayback(
          cachedPlayback,
          persistedPlayback
        ) ? persistedPlayback : cachedPlayback;
        if (authoritativePlayback?.songId) {
          playbackStateByUser.set(userKey, authoritativePlayback);
          realtimeIo?.to(`user:${userKey}`).emit('playbackOwnerChanged', {
            userId: userKey,
            playback: authoritativePlayback
          });
          for (const friendId of updatedUser?.friends || []) {
            realtimeIo?.to(`user:${friendId}`).emit('playbackStatusChanged', {
              userId: userKey,
              playback: authoritativePlayback
            });
          }
        }
      }
    } else {
      updatedUser = await User.findByIdAndUpdate(userId, updateData, {
        returnDocument: 'after'
      }).select('friends isOnline lastActive lastPlayedHistory').lean();
    }
    if (updateData.lastPlayed && updatedUser) {
      const currentPlayback = playbackStateByUser.get(String(updatedUser._id));
      playbackStateByUser.set(String(updatedUser._id), {
        ...updateData.lastPlayed,
        sourceUpdatedAt: Math.max(
          Number(currentPlayback?.deviceId === updateData.lastPlayed.deviceId
            ? currentPlayback.sourceUpdatedAt
            : 0) || 0,
          Number(updateData.lastPlayed.sourceUpdatedAt) || 0
        )
      });
      if (completedTransfer) {
        const userKey = String(updatedUser._id);
        if (
          playbackTransferTargetByUser.get(userKey)?.deviceId === completedTransfer.targetDeviceId
          && playbackTransferTargetByUser.get(userKey)?.transferId === completedTransfer.transferId
        ) {
          playbackTransferTargetByUser.delete(userKey);
        }
        clearPlaybackTransferLock(userKey, completedTransfer.transferId);
        if (transferTargetSocketId) playbackSocketByUser.set(userKey, transferTargetSocketId);
        realtimeIo?.to(`user:${userKey}`).emit('playbackOwnerChanged', {
          userId: userKey,
          playback: playbackStateByUser.get(userKey)
        });
      }
      for (const friendId of updatedUser.friends || []) {
        realtimeIo?.to(`user:${friendId}`).emit('playbackStatusChanged', {
          userId: String(updatedUser._id),
          playback: playbackStateByUser.get(String(updatedUser._id))
        });
      }
    }
    if (lastPlayed) emitUserStatsChanged(userId);
    if (shouldRecordHistory) emitUserHistoryChanged(updatedUser);
    if (updatedUser && (typeof isOnline === 'boolean' || lastPlayed)) {
      for (const friendId of updatedUser.friends || []) {
        realtimeIo?.to(`user:${friendId}`).emit('presenceChanged', {
          userId: String(updatedUser._id),
          isOnline: updatedUser.isOnline,
          updatedAt: updatedUser.lastActive
        });
      }
    }
    const authoritativePlayback = playbackStateByUser.get(String(userId))
      || previousUser?.lastPlayed
      || null;
    res.json({ success: true, playback: authoritativePlayback });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users/offline-listening', async (req, res) => {
  try {
    const { batchId, seconds } = req.body;
    const listeningSeconds = Number(seconds);
    if (
      typeof batchId !== 'string'
      || !/^[\w-]{8,80}$/.test(batchId)
      || !Number.isFinite(listeningSeconds)
      || listeningSeconds <= 0
      || listeningSeconds > 3600
    ) {
      return res.status(400).json({ error: 'El lote de escucha offline no es válido.' });
    }

    try {
      const result = await OfflineListeningBatch.updateOne(
        { userId: req.user._id, batchId },
        { $setOnInsert: { seconds: listeningSeconds } },
        { upsert: true }
      );
      if (result.upsertedCount) emitUserStatsChanged(req.user._id);
    } catch (error) {
      if (error.code !== 11000) throw error;
    }

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/users/:id/stats', async (req, res) => {
  try {
    const isSelf = String(req.params.id) === String(req.user._id);
    const isFriend = !isSelf && await User.exists({ _id: req.user._id, friends: req.params.id });
    if (!isSelf && !isFriend) return res.status(403).json({ error: 'Solo puedes consultar estadísticas de amigos.' });
    const user = await User.findById(req.params.id).select('stats friends isAdmin createdAt').lean();
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });
    const offlineListening = await OfflineListeningBatch.aggregate([
      { $match: { userId: new mongoose.Types.ObjectId(req.params.id) } },
      { $group: { _id: null, seconds: { $sum: '$seconds' } } }
    ]);
    const stats = {
      ...(user.stats || {}),
      listeningSeconds: Number(user.stats?.listeningSeconds || 0) + Number(offlineListening[0]?.seconds || 0),
      role: user.isAdmin ? 'Administrador' : 'Usuario',
      createdAt: user.createdAt,
      friendsAdded: user.stats?.friendsAdded ?? (user.friends || []).length
    };
    res.json(stats);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users/settings', async (req, res) => {
  try {
    const { userId, settings } = req.body;
    if (!userId || !settings || typeof settings !== 'object' || Array.isArray(settings)) {
      return res.status(400).json({ error: 'Se requiere userId y un objeto settings válido.' });
    }
    if (settings.secretPhrases !== undefined && (
      !Array.isArray(settings.secretPhrases)
      || !settings.secretPhrases.every(phrase => typeof phrase === 'string')
    )) {
      return res.status(400).json({ error: 'secretPhrases debe ser una lista de frases de texto.' });
    }
    if (settings.secretPhrasesPersonal !== undefined && typeof settings.secretPhrasesPersonal !== 'boolean') {
      return res.status(400).json({ error: 'secretPhrasesPersonal debe ser verdadero o falso.' });
    }
    if (settings.discordImageText !== undefined && (
      typeof settings.discordImageText !== 'string'
      || settings.discordImageText.length > 128
    )) {
      return res.status(400).json({ error: 'discordImageText debe ser texto de hasta 128 caracteres.' });
    }
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado.' });

    const currentSettings = user.toObject().settings || {};
    user.settings = {
      ...currentSettings,
      ...(settings.seekSeconds !== undefined && Number.isFinite(Number(settings.seekSeconds))
        ? { seekSeconds: Number(settings.seekSeconds) }
        : {}),
      ...(settings.maxVolume !== undefined && Number.isFinite(Number(settings.maxVolume))
        ? { maxVolume: Number(settings.maxVolume) }
        : {}),
      ...(settings.secretPhrases !== undefined
        ? { secretPhrases: settings.secretPhrases.map(phrase => phrase.trim()).filter(Boolean) }
        : {}),
      ...(settings.secretPhrasesPersonal !== undefined
        ? { secretPhrasesPersonal: settings.secretPhrasesPersonal }
        : {}),
      ...(settings.discordImageText !== undefined
        ? { discordImageText: settings.discordImageText.trim() }
        : {})
    };
    await user.save();
    emitUserChanged(user._id);
    res.json(user.settings);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/secret-phrases', async (req, res) => {
  try {
    const [user, globalSettings] = await Promise.all([
      User.findById(req.user._id).select('settings.secretPhrases settings.secretPhrasesPersonal').lean(),
      GlobalSettings.findById('secret-phrases').select('secretPhrases').lean()
    ]);
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado.' });
    const personal = user.settings?.secretPhrasesPersonal === true;
    res.json({
      personal,
      phrases: personal ? (user.settings?.secretPhrases || []) : (globalSettings?.secretPhrases || []),
      globalPhrases: globalSettings?.secretPhrases || [],
      personalPhrases: user.settings?.secretPhrases || []
    });
  } catch (error) {
    console.error('No se pudieron cargar las frases secretas.', error);
    res.status(500).json({ error: 'No se pudieron cargar las frases secretas.' });
  }
});

app.post('/api/secret-phrases', async (req, res) => {
  try {
    const { phrases, personal } = req.body || {};
    if (typeof personal !== 'boolean'
      || !Array.isArray(phrases)
      || !phrases.every(phrase => typeof phrase === 'string')) {
      return res.status(400).json({ error: 'Se requiere una lista de frases y el modo personal.' });
    }
    const normalizedPhrases = phrases.map(phrase => phrase.trim()).filter(Boolean);
    let user;
    let globalPhrases;
    if (personal) {
      user = await User.findByIdAndUpdate(
        req.user._id,
        { $set: { 'settings.secretPhrases': normalizedPhrases, 'settings.secretPhrasesPersonal': true } },
        { returnDocument: 'after', runValidators: true }
      ).select('settings');
      globalPhrases = (await GlobalSettings.findById('secret-phrases').select('secretPhrases').lean())
        ?.secretPhrases || [];
    } else {
      const [updatedGlobalSettings, updatedUser] = await Promise.all([
        GlobalSettings.findByIdAndUpdate(
          'secret-phrases',
          { $set: { secretPhrases: normalizedPhrases } },
          { upsert: true, returnDocument: 'after', runValidators: true, setDefaultsOnInsert: true }
        ).select('secretPhrases'),
        User.findByIdAndUpdate(
          req.user._id,
          { $set: { 'settings.secretPhrasesPersonal': false } },
          { returnDocument: 'after', runValidators: true }
        ).select('settings')
      ]);
      user = updatedUser;
      globalPhrases = updatedGlobalSettings?.secretPhrases || [];
      realtimeIo?.emit('secretPhrasesChanged');
    }
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado.' });
    emitUserChanged(user._id);
    res.json({
      personal,
      phrases: personal ? normalizedPhrases : globalPhrases,
      globalPhrases,
      personalPhrases: user.settings?.secretPhrases || []
    });
  } catch (error) {
    console.error('No se pudieron guardar las frases secretas.', error);
    res.status(500).json({ error: 'No se pudieron guardar las frases secretas.' });
  }
});

app.get('/api/users/friends/:userId', async (req, res) => {
  try {
    if (String(req.params.userId) !== String(req.user._id)) {
      return res.status(403).json({ error: 'Solo puedes consultar tu propia lista de amigos.' });
    }
    const user = await User.findById(req.params.userId).populate({
      path: 'friends',
      select: 'username isOnline lastActive lastPlayed lastPlayedHistory profilePhoto isAdmin friends',
      populate: {
        path: 'friends',
        select: 'username isOnline lastActive lastPlayed lastPlayedHistory profilePhoto isAdmin'
      }
    });
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });
    const friends = (user.friends || []).filter(Boolean).map(friend => {
      const friendData = friend.toObject();
      if (friendData.profilePhoto && friendData.profilePhoto.includes('drive.google.com')) {
        friendData.profilePhoto = `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(friendData.profilePhoto)}`;
      }
      friendData.friends = (friendData.friends || []).filter(Boolean).map(nestedFriend => {
        if (nestedFriend.profilePhoto && nestedFriend.profilePhoto.includes('drive.google.com')) {
          nestedFriend.profilePhoto = `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(nestedFriend.profilePhoto)}`;
        }
        return nestedFriend;
      });
      return friendData;
    });
    res.json(friends);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/users/friends/add', async (req, res) => {
  try {
    const { userId, friendUsername } = req.body;
    const friend = await User.findOne({ username: friendUsername });
    if (!friend) return res.status(404).json({ error: 'Usuario a añadir no encontrado' });
    if (friend._id.toString() === userId) return res.status(400).json({ error: 'No puedes añadirte a ti mismo' });

    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });
    await User.updateOne(
      { _id: userId, friends: { $ne: friend._id } },
      {
        $addToSet: { friends: friend._id },
        $inc: { 'stats.friendsAdded': 1 }
      }
    );
    await User.updateOne(
      { _id: friend._id, friends: { $ne: user._id } },
      {
        $addToSet: { friends: user._id },
        $inc: { 'stats.friendsAdded': 1 }
      }
    );

    realtimeIo?.to(`user:${user._id}`).emit('friendsChanged');
    realtimeIo?.to(`user:${friend._id}`).emit('friendsChanged');
    emitUserStatsChanged(user._id);
    emitUserStatsChanged(friend._id);
    res.json({ success: true, friend: { _id: friend._id, username: friend.username, isOnline: friend.isOnline } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/users/friends/:friendId', async (req, res) => {
  const friendId = normalizeUserId(req.params.friendId);
  if (!friendId || !isValidObjectId(friendId) || friendId === String(req.user._id)) {
    return res.status(400).json({ error: 'El amigo indicado no es válido.' });
  }
  try {
    const [user, friend] = await Promise.all([
      User.findById(req.user._id).select('friends'),
      User.findById(friendId).select('_id')
    ]);
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado.' });
    if (!friend) return res.status(404).json({ error: 'El usuario ya no existe.' });
    if (!(user.friends || []).some(id => String(id) === friendId)) {
      return res.status(404).json({ error: 'Este usuario no está en tu lista de amigos.' });
    }

    await Promise.all([
      User.updateOne({ _id: req.user._id }, { $pull: { friends: friend._id } }),
      User.updateOne({ _id: friend._id }, { $pull: { friends: req.user._id } })
    ]);
    realtimeIo?.to(`user:${req.user._id}`).emit('friendsChanged');
    realtimeIo?.to(`user:${friend._id}`).emit('friendsChanged');

    const sessionId = listenTogetherQueueSessionByUser.get(String(req.user._id));
    const session = sessionId ? listenTogetherQueueSessions.get(sessionId) : null;
    if (session && [session.hostId, session.followerId].includes(friendId)) {
      removeListenTogetherQueueSession(session.sessionId);
    }
    res.json({ success: true });
  } catch (error) {
    console.error('No se pudo eliminar al amigo.', error);
    res.status(500).json({ error: 'No se pudo eliminar al amigo.' });
  }
});

app.get('/api/messages/:userId/:friendId', async (req, res) => {
  try {
    const { userId, friendId } = req.params;
    if (String(userId) !== String(req.user._id)) {
      return res.status(403).json({ error: 'Solo puedes consultar tus propias conversaciones.' });
    }
    if (!isValidObjectId(userId) || !isValidObjectId(friendId)) {
      return res.status(400).json({ error: 'Usuarios no válidos' });
    }
    const chatUser = await requireUser(userId);
    if (!chatUser || !(chatUser.friends || []).some(id => String(id) === String(friendId))) {
      return res.status(403).json({ error: 'Solo puedes consultar chats con tus amigos' });
    }
    const conversationFilter = {
      $or: [
        { sender: userId, receiver: friendId },
        { sender: friendId, receiver: userId }
      ]
    };
    const messages = await Message.find(conversationFilter).sort({ timestamp: 1, _id: 1 }).lean();
    const readResult = await Message.updateMany(
      { receiver: userId, sender: friendId, readAt: { $exists: false } },
      { $set: { readAt: new Date() } }
    );
    if (readResult.modifiedCount) {
      realtimeIo?.to(`user:${friendId}`).emit('messagesRead', { readerId: userId });
    }
    res.json(messages);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/messages', async (req, res) => {
  try {
    const { sender, receiver, content, clientId } = req.body;
    if (!sender || !receiver || !String(content || '').trim()) return res.status(400).json({ error: 'Datos incompletos' });
    if (!isValidObjectId(sender) || !isValidObjectId(receiver) || String(sender) === String(receiver)) {
      return res.status(400).json({ error: 'Usuarios no válidos' });
    }
    if (clientId !== undefined && (
      typeof clientId !== 'string'
      || clientId.length > 100
      || !clientId.trim()
    )) {
      return res.status(400).json({ error: 'Identificador de mensaje no válido' });
    }
    const [senderUser, receiverUser] = await Promise.all([requireUser(sender), requireUser(receiver)]);
    if (!senderUser || !receiverUser) return res.status(404).json({ error: 'Usuario no encontrado' });
    if (!(senderUser.friends || []).some(id => String(id) === String(receiver))) {
      return res.status(403).json({ error: 'Solo puedes enviar mensajes a tus amigos' });
    }

    if (clientId) {
      const existingMessage = await Message.findOne({ sender, receiver, clientId });
      if (existingMessage) return res.json(existingMessage);
    }
    const message = new Message({
      sender,
      receiver,
      content: String(content).trim(),
      ...(clientId ? { clientId } : {})
    });
    await message.save();
    await User.findByIdAndUpdate(sender, { $inc: { 'stats.messagesSent': 1 } });
    emitUserStatsChanged(sender);
    if (realtimeIo) {
      realtimeIo.to(`user:${receiver}`).emit('messageReceived', { message: message.toObject() });
      realtimeIo.to(`user:${sender}`).emit('messageSent', { message: message.toObject() });
    }
    res.json(message);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/notifications/:userId', async (req, res) => {
  try {
    if (String(req.params.userId) !== String(req.user._id)) {
      return res.status(403).json({ error: 'Solo puedes consultar tus propias notificaciones.' });
    }
    if (!isValidObjectId(req.params.userId)) return res.status(400).json({ error: 'Usuario no válido' });
    const notifications = await Message.find({
      receiver: req.params.userId,
      readAt: { $exists: false }
    }).sort({ timestamp: -1 }).lean();
    res.json(notifications);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/notifications/:userId/read', async (req, res) => {
  try {
    if (String(req.params.userId) !== String(req.user._id)) {
      return res.status(403).json({ error: 'Solo puedes actualizar tus propias notificaciones.' });
    }
    if (!isValidObjectId(req.params.userId)) return res.status(400).json({ error: 'Usuario no válido' });
    await Message.updateMany({ receiver: req.params.userId, readAt: { $exists: false } }, { $set: { readAt: new Date() } });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/songs', async (req, res) => {
  if (!isDatabaseReady()) {
    return res.status(503).json({ error: 'La base de datos no está disponible.' });
  }

  try {
    const songs = await Song.find()
      .populate('addedBy', 'username profilePhoto')
      .populate('editedBy', 'username profilePhoto')
      .lean();
    const songsWithProxy = songs.map(song => {
      const songObj = song;
      if (songObj.path && songObj.path.includes('drive.google.com')) {
        songObj.path = `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(songObj.path)}`;
      }
      if (songObj.cover && songObj.cover.includes('drive.google.com')) {
        songObj.cover = `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(songObj.cover)}`;
      }
      for (const contributor of [songObj.addedBy, songObj.editedBy]) {
        if (contributor?.profilePhoto && contributor.profilePhoto.includes('drive.google.com')) {
          contributor.profilePhoto = `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(contributor.profilePhoto)}`;
        }
      }
      return songObj;
    });
    const responseBody = JSON.stringify({ songs: songsWithProxy });
    const etag = `W/"${createHash('sha256').update(responseBody).digest('hex')}"`;
    res.set('Cache-Control', 'private, no-cache');
    res.vary('Authorization');
    res.set('ETag', etag);
    const ifNoneMatch = req.get('If-None-Match');
    const matchesEtag = ifNoneMatch?.split(',').some(candidate => {
      const normalizedCandidate = candidate.trim().replace(/^W\//, '');
      return normalizedCandidate === '*' || normalizedCandidate === etag.replace(/^W\//, '');
    });
    if (matchesEtag) return res.status(304).end();
    return res.type('json').send(responseBody);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/discord/artwork-url', async (req, res) => {
  if (!isValidObjectId(req.body?.songId)) {
    return res.status(400).json({ error: 'La cancion para obtener la portada no es valida.' });
  }

  try {
    const song = await Song.findById(req.body.songId).select('cover').lean();
    if (!song?.cover || song.cover === '/img/vinculo.png') {
      return res.status(404).json({ error: 'La cancion no tiene una portada disponible.' });
    }

    const publicAppUrl = new URL(process.env.PUBLIC_APP_URL || 'https://mmamgc.onrender.com/');
    if (publicAppUrl.protocol !== 'https:' || publicAppUrl.username || publicAppUrl.password) {
      return res.status(503).json({ error: 'PUBLIC_APP_URL debe ser una URL HTTPS publica.' });
    }
    const isDriveCover = song.cover.includes('drive.google.com');
    const driveFileId = isDriveCover ? extractDriveId(song.cover) : null;
    if (isDriveCover && !/^[\w-]{25,}$/.test(driveFileId || '')) {
      return res.status(400).json({ error: 'La URL de portada de Google Drive no es valida.' });
    }
    const imageUrl = isDriveCover
      ? new URL(`/api/media/${driveFileId}`, publicAppUrl)
      : new URL(song.cover, publicAppUrl);
    if (imageUrl.protocol !== 'https:' || imageUrl.username || imageUrl.password
      || imageUrl.origin !== publicAppUrl.origin) {
      return res.status(400).json({ error: 'La portada debe estar alojada en el servidor HTTPS de la aplicacion.' });
    }

    await verifyDiscordCoverUrl(imageUrl.href);
    return res.json({ largeImageUrl: imageUrl.href });
  } catch (error) {
    console.error('No se pudo preparar la portada para Discord:', error);
    return res.status(502).json({
      error: 'No se pudo preparar la portada para Discord.',
      reason: error.message || 'Error desconocido al validar la portada.'
    });
  }
});

app.get('/api/spotify/status', async (req, res) => {
  try {
    const user = await User.findById(req.user._id)
      .select('+spotify.refreshTokenEncrypted +spotify.profileId spotify.scopes')
      .lean();
    const connected = Boolean(user?.spotify?.refreshTokenEncrypted);
    const sharedPlaylistsCount = connected && user?.spotify?.profileId
      ? await shareCollaborativeSpotifyPlaylistsWithLinkedUser(req.user._id, user.spotify.profileId)
      : 0;
    res.json({
      configured: Boolean(getSpotifyConfiguration()),
      connected,
      requiredScopesGranted: SPOTIFY_REQUIRED_SCOPES.every(scope => user?.spotify?.scopes?.includes(scope)),
      playlistScopesGranted: SPOTIFY_PLAYLIST_SCOPES.every(scope => user?.spotify?.scopes?.includes(scope)),
      identityLinked: Boolean(user?.spotify?.profileId),
      sharedPlaylistsCount
    });
  } catch (error) {
    console.error('No se pudo consultar la conexión de Spotify.', error);
    res.status(500).json({ error: 'No se pudo consultar la conexión de Spotify.' });
  }
});

app.get('/api/spotify/access-token', async (req, res) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const accessToken = await getSpotifyAccessToken(req.user, req.query.refresh === 'true');
    const token = spotifyAccessTokenCache.get(String(req.user._id));
    res.json({ accessToken, expiresAt: token?.expiresAt || Date.now() + 3600_000 });
  } catch (error) {
    const statusCode = error.statusCode || (error.response ? 502 : 500);
    console.error('No se pudo emitir un token de acceso para Spotify.', error.message || error);
    res.status(statusCode).json({
      error: error.statusCode ? error.message : 'No se pudo autorizar la consulta directa a Spotify.'
    });
  }
});

app.post('/api/spotify/connect', async (req, res) => {
  const configuration = getSpotifyConfiguration();
  if (!configuration) {
    return res.status(503).json({ error: 'Spotify no está configurado en el servidor.' });
  }
  const state = jwt.sign({ purpose: 'spotify_oauth' }, jwtSecret, {
    subject: String(req.user._id),
    expiresIn: '10m'
  });
  const authorizationUrl = new URL('https://accounts.spotify.com/authorize');
  authorizationUrl.search = new URLSearchParams({
    client_id: configuration.clientId,
    response_type: 'code',
    redirect_uri: configuration.redirectUri,
    scope: SPOTIFY_REQUIRED_SCOPES.join(' '),
    show_dialog: 'true',
    state
  }).toString();
  res.json({ authorizationUrl: authorizationUrl.toString() });
});

app.get('/api/spotify/callback', async (req, res) => {
  const redirectToApp = result => {
    const appUrl = process.env.PUBLIC_APP_URL
      || (process.env.NODE_ENV === 'production' ? '' : 'http://localhost:5173');
    if (!appUrl) return res.status(503).send('PUBLIC_APP_URL no está configurado.');
    const redirectUrl = new URL(appUrl);
    redirectUrl.searchParams.set('spotify', result);
    return res.redirect(302, redirectUrl.toString());
  };
  try {
    if (typeof req.query.error === 'string') return redirectToApp('error');
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    if (!code || !state) return redirectToApp('error');
    const statePayload = jwt.verify(state, jwtSecret);
    const userId = normalizeUserId(statePayload.sub);
    if (statePayload.purpose !== 'spotify_oauth' || !userId || !isValidObjectId(userId)) {
      return redirectToApp('error');
    }
    const configuration = getSpotifyConfiguration();
    if (!configuration) return redirectToApp('error');
    const tokenResponse = await axios.post(
      'https://accounts.spotify.com/api/token',
      new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: configuration.redirectUri
      }),
      {
        auth: { username: configuration.clientId, password: configuration.clientSecret },
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 15000
      }
    );
    if (!tokenResponse.data.refresh_token) throw new Error('Spotify no devolvió un token renovable.');
    let spotifyProfileId = '';
    try {
      const profileResponse = await axios.get('https://api.spotify.com/v1/me', {
        headers: { Authorization: `Bearer ${tokenResponse.data.access_token}` },
        timeout: 15000
      });
      spotifyProfileId = typeof profileResponse.data.id === 'string'
        ? profileResponse.data.id.trim().slice(0, 100)
        : '';
    } catch (error) {
      console.warn(
        'Spotify no permitió guardar el identificador de perfil para vincular la cuenta de AMGC.',
        error.response?.status || error.message || error
      );
    }
    const user = await User.findById(userId)
      .select('+spotify.refreshTokenEncrypted +spotify.profileId');
    if (!user) return redirectToApp('error');
    user.spotify = {
      refreshTokenEncrypted: encryptSpotifyRefreshToken(tokenResponse.data.refresh_token),
      scopes: typeof tokenResponse.data.scope === 'string'
        ? tokenResponse.data.scope.split(/\s+/).filter(Boolean)
        : [...SPOTIFY_REQUIRED_SCOPES],
      profileId: spotifyProfileId || user.spotify?.profileId || ''
    };
    await user.save();
    spotifyLikedTracksCache.delete(String(user._id));
    spotifyAccessTokenCache.delete(String(user._id));
    await Promise.all([
      SpotifyLikedTracksCachePage.deleteMany({ userId: user._id }),
      SpotifyLikedTracksCacheState.deleteOne({ userId: user._id })
    ]);
    return redirectToApp('connected');
  } catch (error) {
    console.error('No se pudo completar la conexión con Spotify.', error.message || error);
    return redirectToApp('error');
  }
});

app.get('/api/spotify/liked-tracks', async (req, res) => {
  try {
    const offset = Number.parseInt(req.query.offset, 10) || 0;
    const pageSize = req.query.pageSize === undefined
      ? SPOTIFY_TRACKS_PER_PAGE
      : Number(req.query.pageSize);
    if (
      ![SPOTIFY_API_PAGE_SIZE, SPOTIFY_TRACKS_PER_PAGE].includes(pageSize)
      || offset < 0
      || offset > 100_000
      || offset % pageSize !== 0
    ) {
      return res.status(400).json({ error: 'La posición de la lista de Spotify no es válida.' });
    }
    const spotifyLink = await User.exists({
      _id: req.user._id,
      'spotify.refreshTokenEncrypted': { $exists: true, $ne: '' }
    });
    if (!spotifyLink) {
      return res.status(401).json({ error: 'Conecta Spotify para cargar tus canciones guardadas.' });
    }
    res.set('Cache-Control', 'private, no-store');
    const snapshot = await getSpotifyLikedTracksCachePage(
      req.user._id,
      offset,
      Math.min(pageSize, SPOTIFY_API_PAGE_SIZE),
      typeof req.query.snapshotId === 'string' ? req.query.snapshotId : '',
      req.query.refresh === 'true'
    );
    let page = snapshot.page;
    if (pageSize === SPOTIFY_TRACKS_PER_PAGE) {
      page = await getSpotifyLikedTracksCacheBatch(
        req.user._id,
        offset,
        snapshot.snapshotId,
        page,
        () => getSpotifyAccessToken(req.user)
      );
    } else if (!page) {
      const accessToken = await getSpotifyAccessToken(req.user);
      page = await fetchSpotifyLikedTracks(String(req.user._id), accessToken, offset, pageSize);
      await saveSpotifyLikedTracksCachePage(
        req.user._id,
        snapshot.snapshotId,
        offset,
        pageSize,
        page
      );
    }
    const metadataPairs = page.tracks.map(track => ({
      name: (track.name || '').slice(0, 200),
      artist: track.artists?.map(artist => artist.name).filter(Boolean).join(', ').slice(0, 200) || '',
      primaryArtist: track.artists?.find(artist => artist?.name)?.name?.slice(0, 200) || ''
    })).filter(pair => pair.name && pair.artist);
    const uniquePairs = new Map(metadataPairs.map(pair => [
      `${normalizeSongMetadata(pair.name)}\u0000${normalizeSongMetadata(pair.artist)}`,
      pair
    ]));
    const pairConditions = [...uniquePairs.values()].map(pair => ({
      name: pair.name,
      artist: pair.artist
    }));
    const matchingConditions = [...pairConditions, ...buildArtistSearchConditions(metadataPairs)];
    const [existingSongs, existingSuggestions] = matchingConditions.length
      ? await Promise.all([
        Song.find({ $or: matchingConditions }).collation(songMetadataCollation()).select('name artist').lean(),
        SongSuggestion.find({
          $or: [...matchingConditions, { spotifyTrackId: { $in: page.tracks.map(track => track.id) } }]
        }).collation(songMetadataCollation()).select('name artist spotifyTrackId').lean()
      ])
      : [[], []];
    const programSongsByArtist = groupSongsByArtist(existingSongs);
    const suggestedSongsByArtist = groupSongsByArtist(existingSuggestions);
    const suggestedTrackIds = new Set(existingSuggestions.map(item => item.spotifyTrackId).filter(Boolean));
    res.json({
      snapshotId: snapshot.snapshotId,
      tracks: page.tracks.map(track => {
        const artist = track.artists?.map(item => item.name).filter(Boolean).join(', ') || 'Artista desconocido';
        const primaryArtist = track.artists?.find(item => item?.name)?.name || '';
        const programCandidates = getSongCandidatesByArtists(programSongsByArtist, artist, primaryArtist);
        const suggestionCandidates = getSongCandidatesByArtists(suggestedSongsByArtist, artist, primaryArtist);
        return {
          id: track.id,
          name: track.name,
          artist,
          primaryArtist,
          coverUrl: track.album?.images?.[0]?.url || '',
          album: track.album?.name || '',
          externalUrl: track.external_urls?.spotify || '',
          duration: Math.max(0, Math.round((Number(track.duration_ms) || 0) / 1000)),
          isInProgram: hasSongMatch(programCandidates, track.name, artist, primaryArtist),
          isSuggested: suggestedTrackIds.has(track.id)
            || hasSongMatch(suggestionCandidates, track.name, artist, primaryArtist)
        };
      }),
      total: page.total,
      hasMore: page.hasMore,
      nextOffset: page.nextOffset
    });
  } catch (error) {
    const isSpotifyLimit = [
      'SPOTIFY_RATE_LIMIT',
      'SPOTIFY_QUOTA_EXCEEDED'
    ].includes(error.code);
    if (error.code === 'SPOTIFY_QUOTA_EXCEEDED') {
      await SpotifyLikedTracksCacheState.updateOne(
        { userId: req.user._id },
        { $set: { quotaRetryAfterAt: new Date(Date.now() + error.retryAfterMs) } },
        { upsert: true }
      );
    }
    const statusCode = error.statusCode || (error.response?.status === 429 ? 429 : error.response ? 502 : 500);
    console.error('No se pudieron cargar los Me gusta de Spotify.', error.message || error);
    res.status(statusCode).json({
      error: isSpotifyLimit
        ? error.message
        : error.statusCode ? error.message : 'Spotify no respondió al cargar tus canciones guardadas.',
      ...(isSpotifyLimit
        ? {
          code: error.code,
          retryAfterMs: error.retryAfterMs,
          reason: error.spotifyReason || undefined
        }
        : {})
    });
  }
});

app.get('/api/spotify/playlists', async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select('spotify.scopes').lean();
    if (!SPOTIFY_PLAYLIST_SCOPES.every(scope => user?.spotify?.scopes?.includes(scope))) {
      return res.status(403).json({ error: 'Actualiza los permisos de Spotify para importar playlists.' });
    }
    const spotifyPlaylists = [];
    let total = 0;
    let offset = 0;
    while (true) {
      const response = await requestSpotifyApi(req.user, 'me/playlists', {
        limit: SPOTIFY_API_PAGE_SIZE,
        offset
      });
      const page = Array.isArray(response.data.items) ? response.data.items : [];
      total = Math.max(total, Number(response.data.total) || 0);
      spotifyPlaylists.push(...page);
      if (!response.data.next || !page.length) break;
      offset += page.length;
    }
    const linkedPlaylists = await Playlist.find({
      spotifyPlaylistId: { $in: spotifyPlaylists.map(item => item.id).filter(Boolean) },
      $or: [{ userId: req.user._id }, { sharedWith: req.user._id }]
    }).select('id spotifyPlaylistId spotifyCheckedAt userId').lean();
    const linkedBySpotifyId = new Map();
    linkedPlaylists.forEach(item => {
      const current = linkedBySpotifyId.get(item.spotifyPlaylistId);
      const isOwnedByCurrentUser = String(item.userId) === String(req.user._id);
      if (!current || (isOwnedByCurrentUser && !current.isOwnedByCurrentUser)) {
        linkedBySpotifyId.set(item.spotifyPlaylistId, { ...item, isOwnedByCurrentUser });
      }
    });
    res.json({
      playlists: spotifyPlaylists.filter(item => item?.id && item.name).map(item => {
        const linked = linkedBySpotifyId.get(item.id);
        const rawImage = item.images?.find(candidate => typeof candidate?.url === 'string')?.url || '';
        const image = getSpotifyPlaylistImageUrl(rawImage);
        return {
          id: item.id,
          name: String(item.name).slice(0, 200),
          description: typeof item.description === 'string' ? item.description.slice(0, 1000) : '',
          image,
          ownerName: getSpotifyDisplayName(item.owner?.display_name, item.owner?.id) || 'Dueño de Spotify',
          isPublic: item.public === true,
          totalTracks: Math.max(0, Number(item.items?.total ?? item.tracks?.total) || 0),
          linkedPlaylistId: linked?.id || '',
          checkedAt: linked?.spotifyCheckedAt || null
        };
      }),
      total
    });
  } catch (error) {
    const statusCode = error.statusCode || (error.response ? 502 : 500);
    console.error('No se pudieron cargar las playlists de Spotify.', error.message || error);
    res.status(statusCode).json({
      error: error.statusCode
        ? error.message
        : error.response?.status === 403
          ? 'Spotify no permitió leer esta cuenta. Actualiza los permisos de Spotify e inténtalo de nuevo.'
          : 'No se pudieron cargar las playlists de Spotify.'
    });
  }
});

app.post('/api/spotify/playlists/:spotifyPlaylistId/import', async (req, res) => {
  try {
    const spotifyPlaylistId = String(req.params.spotifyPlaylistId || '');
    const refreshAttribution = req.body?.refreshAttribution === true;
    if (!/^[A-Za-z0-9]{10,40}$/.test(spotifyPlaylistId)) {
      return res.status(400).json({ error: 'La playlist de Spotify no es válida.' });
    }
    const user = await User.findById(req.user._id).select('spotify.scopes').lean();
    if (!SPOTIFY_PLAYLIST_SCOPES.every(scope => user?.spotify?.scopes?.includes(scope))) {
      return res.status(403).json({ error: 'Actualiza los permisos de Spotify para importar playlists.' });
    }
    const [playlistResponse, ownedPlaylist, sharedPlaylist] = await Promise.all([
      requestSpotifyApi(req.user, `playlists/${encodeURIComponent(spotifyPlaylistId)}`),
      Playlist.findOne({ userId: req.user._id, spotifyPlaylistId }),
      Playlist.findOne({ sharedWith: req.user._id, spotifyPlaylistId })
    ]);
    const existingPlaylist = ownedPlaylist || sharedPlaylist;
    const spotifyPlaylist = playlistResponse.data;
    if (String(spotifyPlaylist.id || '') !== spotifyPlaylistId) {
      return res.status(502).json({ error: 'Spotify devolvió otra playlist.' });
    }
    const spotifyTotal = Math.max(0, Number(spotifyPlaylist.items?.total ?? spotifyPlaylist.tracks?.total) || 0);
    if (spotifyTotal > SPOTIFY_PLAYLIST_TRACKS_MAX) {
      return res.status(413).json({
        error: `La playlist supera el límite de ${SPOTIFY_PLAYLIST_TRACKS_MAX} canciones admitidas.`
      });
    }
    const sameSnapshot = Boolean(
      existingPlaylist
      && spotifyPlaylist.snapshot_id
      && existingPlaylist.spotifySnapshotId === spotifyPlaylist.snapshot_id
      && existingPlaylist.spotifyTracks.length === spotifyTotal
    );
    const refreshLegacyAttribution = Boolean(
      existingPlaylist
      && Number(existingPlaylist.spotifyAttributionVersion || 0) < 1
    );
    const hasMissingContributorName = Boolean(existingPlaylist?.spotifyTracks?.some(entry => (
      entry.spotifyAddedById
      && !getSpotifyDisplayName(entry.spotifyAddedByName, entry.spotifyAddedById)
    )));
    const shouldRefreshAttribution = refreshAttribution
      || refreshLegacyAttribution
      || hasMissingContributorName;
    const sourceEntries = sameSnapshot && !shouldRefreshAttribution
      ? existingPlaylist.spotifyTracks.map(entry => entry.toObject())
      : await fetchSpotifyPlaylistItems(req.user, spotifyPlaylistId, spotifyTotal);
    if (sourceEntries.length !== spotifyTotal) {
      const error = new Error('Spotify no devolvió todos los elementos de la playlist. Inténtalo de nuevo.');
      error.statusCode = 502;
      throw error;
    }
    await mapSpotifyAddedByNamesToAmgcUsers(sourceEntries);
    if ((!sameSnapshot || shouldRefreshAttribution) && spotifyPlaylist.snapshot_id) {
      const currentPlaylist = await requestSpotifyApi(
        req.user,
        `playlists/${encodeURIComponent(spotifyPlaylistId)}`
      );
      if (currentPlaylist.data.snapshot_id !== spotifyPlaylist.snapshot_id) {
        const error = new Error('La playlist cambió durante la importación. Inténtalo de nuevo.');
        error.statusCode = 409;
        throw error;
      }
    }
    const uniqueMetadataPairs = new Map(sourceEntries
      .filter(entry => entry.name && entry.artist)
      .map(entry => [
        `${normalizeSongMetadata(entry.name)}\u0000${normalizeSongMetadata(entry.artist)}`,
        { name: entry.name, artist: entry.artist }
      ]));
    const catalogMatchConditions = [
      ...[...uniqueMetadataPairs.values()].map(pair => ({
        name: pair.name,
        artist: pair.artist
      })),
      ...buildArtistSearchConditions(sourceEntries)
    ];
    const candidates = catalogMatchConditions.length
      ? await Song.find({ $or: catalogMatchConditions })
        .select('_id name artist')
        .collation(songMetadataCollation())
        .lean()
      : [];
    const songsByArtist = groupSongsByArtist(candidates);
    const previousTracksBySpotifyId = new Map(
      (existingPlaylist?.spotifyTracks || [])
        .filter(entry => entry.spotifyTrackId)
        .map(entry => [entry.spotifyTrackId, entry])
    );
    const manualSongIds = [...new Set(
      [...previousTracksBySpotifyId.values()]
        .filter(entry => entry.manuallyLinked && entry.songId)
        .map(entry => String(entry.songId._id || entry.songId))
    )];
    const existingManualSongIds = new Set(
      manualSongIds.length
        ? (await Song.find({ _id: { $in: manualSongIds } }).select('_id').lean())
          .map(song => String(song._id))
        : []
    );
    const spotifyTracks = sourceEntries.map(entry => {
      const primaryArtist = entry.primaryArtist || getPrimaryArtistName(entry.artist);
      const artistSongs = getSongCandidatesByArtists(songsByArtist, entry.artist, primaryArtist);
      const previousTrack = previousTracksBySpotifyId.get(entry.spotifyTrackId);
      const manuallyLinkedSongId = previousTrack?.manuallyLinked
        && existingManualSongIds.has(String(previousTrack.songId?._id || previousTrack.songId))
        ? previousTrack.songId?._id || previousTrack.songId
        : null;
      const matchingSong = manuallyLinkedSongId
        ? { _id: manuallyLinkedSongId }
        : (entry.spotifyTrackId || entry.local)
        ? findBestSongMatch(artistSongs, entry.name, entry.artist, primaryArtist)
        : null;
      return {
        spotifyTrackId: entry.spotifyTrackId || '',
        uri: entry.uri || '',
        songId: matchingSong?._id,
        manuallyLinked: Boolean(manuallyLinkedSongId),
        position: Number(entry.position) || 0,
        name: entry.name || 'Contenido no disponible',
        artist: entry.artist || 'Artista desconocido',
        primaryArtist,
        spotifyAddedById: entry.spotifyAddedById || '',
        spotifyAddedByName: getSpotifyDisplayName(entry.spotifyAddedByName, entry.spotifyAddedById),
        spotifyAddedByPhoto: entry.spotifyAddedByPhoto || '',
        spotifyAddedByUrl: entry.spotifyAddedByUrl || '',
        spotifyAddedAt: entry.spotifyAddedAt || '',
        album: entry.album || '',
        coverUrl: entry.coverUrl || '',
        externalUrl: entry.externalUrl || '',
        duration: Math.max(0, Number(entry.duration) || 0),
        local: entry.local === true
      };
    });
    const matchedSongIds = spotifyTracks.filter(track => track.songId).map(track => track.songId);
    const nextDuration = spotifyTracks.reduce((total, track) => total + track.duration, 0);
    const mappedIdsChanged = !existingPlaylist
      || existingPlaylist.spotifyTracks.length !== spotifyTracks.length
      || spotifyTracks.some((track, index) => (
        String(existingPlaylist.spotifyTracks[index]?.songId || '') !== String(track.songId || '')
      ));
    const attributionChanged = Boolean(existingPlaylist && spotifyTracks.some((track, index) => {
      const previousTrack = existingPlaylist.spotifyTracks[index];
      return previousTrack?.spotifyAddedById !== track.spotifyAddedById
        || previousTrack?.spotifyAddedByName !== track.spotifyAddedByName
        || previousTrack?.spotifyAddedByPhoto !== track.spotifyAddedByPhoto
        || previousTrack?.spotifyAddedByUrl !== track.spotifyAddedByUrl
        || previousTrack?.spotifyAddedAt !== track.spotifyAddedAt;
    }));
    const checkedAt = new Date();
    const spotifyImage = spotifyPlaylist.images?.find(candidate => (
      typeof candidate?.url === 'string' && getSpotifyPlaylistImageKey(candidate.url)
    ))?.url || '';
    let photo = '';
    const spotifyImageKey = getSpotifyPlaylistImageKey(spotifyImage);
    if (spotifyImageKey) {
      if (
        existingPlaylist?.spotifyImageKey === spotifyImageKey
        && existingPlaylist.photo?.includes('drive.google.com')
      ) {
        photo = existingPlaylist.photo;
      } else {
        photo = await persistSpotifyPlaylistImage(spotifyPlaylistId, spotifyImage);
      }
    }
    const nextName = String(spotifyPlaylist.name || 'Playlist de Spotify').trim().slice(0, 200);
    const nextDescription = typeof spotifyPlaylist.description === 'string'
      ? spotifyPlaylist.description.slice(0, 1000)
      : '';
    const nextOwnerId = String(spotifyPlaylist.owner?.id || '').slice(0, 100);
    const linkedSpotifyParticipants = await getUniqueLinkedAmgcSpotifyUsers([
      nextOwnerId,
      ...spotifyTracks.map(track => track.spotifyAddedById)
    ]);
    const linkedOwner = linkedSpotifyParticipants.get(nextOwnerId);
    const nextCollaborative = spotifyPlaylist.collaborative === true;
    const currentSharedIds = new Set((existingPlaylist?.sharedWith || []).map(String));
    const linkedParticipantIdsToAdd = [...new Set(
      [...linkedSpotifyParticipants.values()]
        .map(participant => String(participant._id))
        .filter(userId => userId && userId !== String(req.user._id) && !currentSharedIds.has(userId))
    )];
    const ownerProfile = nextOwnerId
      ? (await getSpotifyUserProfiles(req.user, [nextOwnerId])).get(nextOwnerId)
      : null;
    const nextOwnerName = getSpotifyDisplayName(spotifyPlaylist.owner?.display_name, nextOwnerId)
      || ownerProfile?.name
      || '';
    const nextOwnerPhoto = getSpotifyProfileImageUrl(spotifyPlaylist.owner?.images?.[0]?.url)
      || ownerProfile?.photoUrl
      || '';
    const nextOwnerUrl = getSpotifyProfileUrl(
      nextOwnerId,
      spotifyPlaylist.owner?.external_urls?.spotify || ownerProfile?.profileUrl
    );
    const changed = !sameSnapshot
      || mappedIdsChanged
      || attributionChanged
      || linkedParticipantIdsToAdd.length > 0
      || Boolean(existingPlaylist && (
        existingPlaylist.name !== nextName
        || existingPlaylist.desc !== nextDescription
        || existingPlaylist.photo !== photo
        || existingPlaylist.spotifyOwnerId !== nextOwnerId
        || existingPlaylist.spotifyOwnerName !== nextOwnerName
        || existingPlaylist.spotifyOwnerPhoto !== nextOwnerPhoto
        || existingPlaylist.spotifyOwnerUrl !== nextOwnerUrl
        || existingPlaylist.spotifyOwnerAmgcUserId !== (linkedOwner?._id || '')
        || existingPlaylist.spotifyCollaborative !== nextCollaborative
        || Number(existingPlaylist.spotifyAttributionVersion || 0) < 1
        || existingPlaylist.spotifyImageKey !== spotifyImageKey
        || Number(existingPlaylist.duration) !== nextDuration
      ));
    const playlistId = existingPlaylist?.id || new mongoose.Types.ObjectId().toString();
    const updateFilter = existingPlaylist
      ? { _id: existingPlaylist._id }
      : { userId: req.user._id, spotifyPlaylistId };
    const update = {
      $set: {
        name: nextName,
        desc: nextDescription,
        photo,
        tracks: matchedSongIds,
        trackDetails: [],
        spotifyOwnerId: nextOwnerId,
        spotifyOwnerName: nextOwnerName,
        spotifyOwnerPhoto: nextOwnerPhoto,
        spotifyOwnerUrl: nextOwnerUrl,
        spotifyOwnerAmgcUserId: linkedOwner?._id || '',
        spotifyCollaborative: nextCollaborative,
        spotifySnapshotId: String(spotifyPlaylist.snapshot_id || ''),
        spotifyAttributionVersion: 1,
        spotifyImageKey,
        spotifyCheckedAt: checkedAt,
        spotifyTracks,
        duration: nextDuration,
        updatedAt: changed ? checkedAt : existingPlaylist?.updatedAt || checkedAt
      },
      $setOnInsert: {
        id: playlistId,
        userId: req.user._id,
        createdAt: checkedAt
      }
    };
    if (linkedParticipantIdsToAdd.length) {
      update.$addToSet = { sharedWith: { $each: linkedParticipantIdsToAdd } };
    }
    const savedPlaylist = await Playlist.findOneAndUpdate(
      updateFilter,
      update,
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    if (!existingPlaylist) {
      await User.findByIdAndUpdate(req.user._id, { $inc: { 'stats.playlistsCreated': 1 } });
      emitUserStatsChanged(req.user._id);
    }
    if (changed) emitPlaylistChanged(savedPlaylist, req.user._id);
    res.json({
      success: true,
      playlistId: savedPlaylist.id,
      changed,
      totalTracks: spotifyTracks.length,
      unavailableTracks: spotifyTracks.filter(track => !track.songId && track.spotifyTrackId).length,
      checkedAt
    });
  } catch (error) {
    const statusCode = error.statusCode || (error.response ? 502 : 500);
    console.error('No se pudo importar o sincronizar la playlist de Spotify.', error.message || error);
    res.status(statusCode).json({
      error: error.statusCode
        ? error.message
        : error.response?.status === 403
          ? 'Spotify no permitió leer esta playlist. Actualiza los permisos o verifica que tengas acceso.'
          : 'No se pudo importar o sincronizar la playlist de Spotify.'
    });
  }
});

app.post('/api/playlists/:playlistId/spotify-tracks/:spotifyTrackId/add', async (req, res) => {
  try {
    if (!await authorizePermission(res, req.user, 'edit_songs')) return;
    const { playlistId, spotifyTrackId } = req.params;
    const songId = normalizeUserId(req.body?.songId);
    if (!isValidObjectId(songId)) {
      return res.status(400).json({ error: 'La canción que intentas añadir no es válida.' });
    }
    if (!/^[A-Za-z0-9]{10,40}$/.test(spotifyTrackId)) {
      return res.status(400).json({ error: 'La canción de Spotify no es válida.' });
    }
    const playlist = await Playlist.findOne({
      id: playlistId,
      spotifyPlaylistId: { $type: 'string' }
    });
    if (!playlist) {
      return res.status(404).json({ error: 'No se encontró la playlist importada de Spotify.' });
    }
    const entries = playlist.spotifyTracks.filter(entry => entry.spotifyTrackId === spotifyTrackId);
    if (!entries.length) {
      return res.status(404).json({ error: 'La canción ya no está en esta playlist de Spotify.' });
    }
    const song = await Song.findById(songId).select('_id').lean();
    if (!song) return res.status(404).json({ error: 'La canción no está en el catálogo.' });
    if (entries.every(entry => String(entry.songId || '') === String(song._id))) {
      return res.json({ success: true, unchanged: true });
    }

    entries.forEach(entry => {
      entry.songId = song._id;
      entry.manuallyLinked = true;
    });
    playlist.tracks = [...new Set(
      playlist.spotifyTracks.filter(entry => entry.songId).map(entry => String(entry.songId))
    )];
    playlist.updatedAt = new Date();
    await playlist.save();
    emitPlaylistChanged(playlist, req.user._id);
    res.json({ success: true });
  } catch (error) {
    console.error('No se pudo añadir la canción a la playlist de Spotify.', error);
    res.status(500).json({ error: 'No se pudo añadir la canción a la playlist.' });
  }
});

app.post('/api/spotify/track-status', async (req, res) => {
  const tracks = req.body?.tracks;
  if (!Array.isArray(tracks) || tracks.length > SPOTIFY_TRACKS_PER_PAGE
    || tracks.some(track => (
      !track
      || typeof track.id !== 'string'
      || !/^[A-Za-z0-9]{10,40}$/.test(track.id)
      || typeof track.name !== 'string'
      || !track.name.trim()
      || track.name.length > 200
      || typeof track.artist !== 'string'
      || !track.artist.trim()
      || track.artist.length > 200
      || (track.primaryArtist !== undefined
        && (typeof track.primaryArtist !== 'string' || track.primaryArtist.length > 200))
    ))) {
    return res.status(400).json({ error: 'La lista de canciones de Spotify no es válida.' });
  }
  try {
    const metadataPairs = tracks.map(track => ({
      id: track.id,
      name: track.name.trim(),
      artist: track.artist.trim(),
      primaryArtist: track.primaryArtist?.trim() || getPrimaryArtistName(track.artist)
    }));
    const uniquePairs = new Map(metadataPairs.map(pair => [
      `${normalizeSongMetadata(pair.name)}\u0000${normalizeSongMetadata(pair.artist)}`,
      pair
    ]));
    const matchingConditions = [
      ...[...uniquePairs.values()].map(pair => ({ name: pair.name, artist: pair.artist })),
      ...buildArtistSearchConditions(metadataPairs)
    ];
    const [existingSongs, existingSuggestions] = matchingConditions.length
      ? await Promise.all([
        Song.find({ $or: matchingConditions }).collation(songMetadataCollation()).select('name artist').lean(),
        SongSuggestion.find({
          $or: [
            ...matchingConditions,
            { spotifyTrackId: { $in: metadataPairs.map(pair => pair.id) } }
          ]
        }).collation(songMetadataCollation()).select('name artist spotifyTrackId').lean()
      ])
      : [[], []];
    const programSongsByArtist = groupSongsByArtist(existingSongs);
    const suggestedSongsByArtist = groupSongsByArtist(existingSuggestions);
    const suggestedTrackIds = new Set(existingSuggestions.map(item => item.spotifyTrackId).filter(Boolean));
    res.json({
      statuses: metadataPairs.map(track => {
        const programCandidates = getSongCandidatesByArtists(
          programSongsByArtist,
          track.artist,
          track.primaryArtist
        );
        const suggestionCandidates = getSongCandidatesByArtists(
          suggestedSongsByArtist,
          track.artist,
          track.primaryArtist
        );
        return {
          id: track.id,
          isInProgram: hasSongMatch(
            programCandidates,
            track.name,
            track.artist,
            track.primaryArtist
          ),
          isSuggested: suggestedTrackIds.has(track.id)
            || hasSongMatch(
              suggestionCandidates,
              track.name,
              track.artist,
              track.primaryArtist
            )
        };
      })
    });
  } catch (error) {
    console.error('No se pudieron comprobar las canciones de Spotify contra el catálogo.', error);
    res.status(500).json({ error: 'No se pudieron comprobar las canciones contra el catálogo.' });
  }
});

app.post('/api/spotify/import', async (req, res) => {
  try {
    let trackIds = [];
    let selectedTracks = [];
    if (typeof req.body?.spotifyPlaylistId === 'string') {
      if (
        !Array.isArray(req.body.trackIds)
        || !req.body.trackIds.length
        || req.body.trackIds.length > 100
        || req.body.trackIds.some(id => typeof id !== 'string' || !/^[A-Za-z0-9]{10,40}$/.test(id))
      ) {
        return res.status(400).json({ error: 'Selecciona entre 1 y 100 canciones de la playlist.' });
      }
      const requestedIds = [...new Set(req.body.trackIds)];
      if (requestedIds.length > 100) {
        return res.status(400).json({ error: 'Selecciona entre 1 y 100 canciones de la playlist.' });
      }
      const linkedPlaylist = await Playlist.findOne({
        id: req.body.spotifyPlaylistId,
        userId: req.user._id,
        spotifyPlaylistId: { $type: 'string' }
      }).select('spotifyTracks');
      if (!linkedPlaylist) {
        return res.status(404).json({ error: 'No se encontró la playlist de Spotify vinculada.' });
      }
      const unavailableById = new Map(
        linkedPlaylist.spotifyTracks
          .filter(track => (
            track.spotifyTrackId
            && !track.songId
            && !track.local
            && track.name
            && track.artist
            && normalizeSongMetadata(track.artist) !== 'artista desconocido'
          ))
          .map(track => [track.spotifyTrackId, track])
      );
      selectedTracks = requestedIds
        .map(id => unavailableById.get(id))
        .filter(Boolean)
        .map(track => ({
          id: track.spotifyTrackId,
          name: track.name,
          artists: [{ name: track.artist }],
          primaryArtist: track.primaryArtist || getPrimaryArtistName(track.artist),
          duration: Math.max(0, Number(track.duration) || 0),
          album: { images: track.coverUrl ? [{ url: track.coverUrl }] : [] }
        }));
      if (selectedTracks.length !== requestedIds.length) {
        return res.status(400).json({ error: 'Una o varias canciones ya no están disponibles para sugerir.' });
      }
      trackIds = requestedIds;
    } else if (Array.isArray(req.body?.tracks)) {
      if (!req.body.tracks.length || req.body.tracks.length > 100
        || req.body.tracks.some(track => (
          !track
          || typeof track.id !== 'string'
          || !/^[A-Za-z0-9]{10,40}$/.test(track.id)
          || typeof track.name !== 'string'
          || !track.name.trim()
          || track.name.length > 200
          || typeof track.artist !== 'string'
          || !track.artist.trim()
          || track.artist.length > 200
          || (track.primaryArtist !== undefined
            && (typeof track.primaryArtist !== 'string' || track.primaryArtist.length > 200))
          || (track.duration !== undefined
            && (!Number.isFinite(track.duration) || track.duration < 0 || track.duration > 86400))
          || (track.coverUrl !== undefined && typeof track.coverUrl !== 'string')
          || (typeof track.coverUrl === 'string' && track.coverUrl.length > 2048)
        ))) {
        return res.status(400).json({ error: 'La lista de canciones seleccionadas no es válida.' });
      }
      const uniqueTracks = new Map();
      for (const track of req.body.tracks) {
        let coverUrl = '';
        if (track.coverUrl) {
          try {
            const parsedCoverUrl = new URL(track.coverUrl);
            if (parsedCoverUrl.protocol !== 'https:' || parsedCoverUrl.hostname !== 'i.scdn.co'
              || parsedCoverUrl.username || parsedCoverUrl.password
              || (parsedCoverUrl.port && parsedCoverUrl.port !== '443')) {
              throw new Error('Host de portada no válido.');
            }
            coverUrl = parsedCoverUrl.toString();
          } catch {
            return res.status(400).json({ error: 'La URL de portada de Spotify no es válida.' });
          }
        }
        uniqueTracks.set(track.id, {
          id: track.id,
          name: track.name.trim(),
          artists: [{ name: track.artist.trim() }],
          primaryArtist: track.primaryArtist?.trim() || getPrimaryArtistName(track.artist),
          duration: track.duration === undefined ? 0 : track.duration,
          album: { images: coverUrl ? [{ url: coverUrl }] : [] }
        });
      }
      selectedTracks = [...uniqueTracks.values()];
      trackIds = selectedTracks.map(track => track.id);
    } else {
      trackIds = Array.isArray(req.body?.trackIds)
        ? [...new Set(req.body.trackIds.filter(id => typeof id === 'string' && /^[A-Za-z0-9]{10,40}$/.test(id)))]
        : [];
    }
    if (!trackIds.length || trackIds.length > 100) {
      return res.status(400).json({ error: 'Selecciona entre 1 y 100 canciones de Spotify.' });
    }
    if (!selectedTracks.length) {
      const accessToken = await getSpotifyAccessToken(req.user);
      const likedTrackMap = await getSpotifyLikedTracksByIds(req.user._id, accessToken, trackIds);
      selectedTracks = trackIds
        .map(id => likedTrackMap.get(id))
        .filter(track => track && track.name && track.artists?.length);
    }
    if (!selectedTracks.length) {
      return res.status(400).json({ error: 'Las canciones seleccionadas ya no están en tus Me gusta de Spotify.' });
    }

    const metadataPairs = selectedTracks.map(track => ({
      name: track.name.slice(0, 200),
      artist: track.artists.map(artist => artist.name).filter(Boolean).join(', ').slice(0, 200),
      primaryArtist: track.primaryArtist
        || track.artists.find(artist => artist?.name)?.name
        || ''
    }));
    const pairConditions = metadataPairs.map(pair => ({ name: pair.name, artist: pair.artist }));
    const matchingConditions = [
      ...pairConditions,
      ...buildArtistSearchConditions(metadataPairs)
    ];
    const [existingSongs, existingSuggestions] = await Promise.all([
      Song.find({ $or: matchingConditions }).collation(songMetadataCollation()).select('name artist').lean(),
      SongSuggestion.find({
        $or: [
          ...matchingConditions,
          { spotifyTrackId: { $in: trackIds } }
        ]
      }).collation(songMetadataCollation()).select('name artist spotifyTrackId').lean()
    ]);
    const existingSongsByArtist = groupSongsByArtist([...existingSongs, ...existingSuggestions]);
    const existingTrackIds = new Set(existingSuggestions.map(item => item.spotifyTrackId).filter(Boolean));
    const pending = [];
    let duplicateCount = 0;
    for (const track of selectedTracks) {
      const name = track.name.trim().slice(0, 200);
      const artist = track.artists.map(item => item.name).filter(Boolean).join(', ').trim().slice(0, 200);
      const primaryArtist = track.primaryArtist
        || track.artists.find(item => item?.name)?.name
        || getPrimaryArtistName(artist);
      const existingByArtist = getSongCandidatesByArtists(existingSongsByArtist, artist, primaryArtist);
      if (!name || !artist || existingTrackIds.has(track.id)
        || existingByArtist.some(candidate =>
          isSimilarSongMetadata(name, artist, candidate, primaryArtist)
        )) {
        duplicateCount += 1;
        continue;
      }
      addSongToArtistGroups(existingSongsByArtist, { name, artist }, artist, primaryArtist);
      existingTrackIds.add(track.id);
      const coverUrl = track.album?.images?.[0]?.url || '';
      pending.push({
        name,
        artist,
        coverUrl: /^https:\/\/i\.scdn\.co\//i.test(coverUrl) ? coverUrl.slice(0, 2048) : '',
        duration: Math.max(0, Math.round(Number(track.duration) || Number(track.duration_ms) / 1000 || 0)),
        spotifyTrackId: track.id,
        suggestedBy: req.user._id,
        suggestedByName: req.user.username
      });
    }
    const created = pending.length ? await SongSuggestion.create(pending) : [];
    if (created.length) realtimeIo?.emit('songSuggestionsChanged');
    res.json({ imported: created.length, duplicates: duplicateCount });
  } catch (error) {
    const statusCode = error.statusCode || (error.response ? 502 : 500);
    console.error('No se pudieron importar canciones de Spotify.', error.message || error);
    res.status(statusCode).json({
      error: error.statusCode ? error.message : 'No se pudieron importar las canciones seleccionadas.'
    });
  }
});

app.post('/api/spotify/disconnect', async (req, res) => {
  try {
    await User.findByIdAndUpdate(req.user._id, { $unset: { spotify: 1 } });
    spotifyLikedTracksCache.delete(String(req.user._id));
    spotifyAccessTokenCache.delete(String(req.user._id));
    await Promise.all([
      SpotifyLikedTracksCachePage.deleteMany({ userId: req.user._id }),
      SpotifyLikedTracksCacheState.deleteOne({ userId: req.user._id })
    ]);
    res.json({ success: true });
  } catch (error) {
    console.error('No se pudo desconectar Spotify.', error);
    res.status(500).json({ error: 'No se pudo desconectar Spotify.' });
  }
});

app.get('/api/spotify/cover', (req, res) => {
  let coverUrl;
  try {
    coverUrl = typeof req.query.url === 'string' ? new URL(req.query.url) : null;
  } catch {
    return res.status(400).json({ error: 'La URL de portada de Spotify no es válida.' });
  }
  if (!coverUrl || coverUrl.protocol !== 'https:' || coverUrl.hostname !== 'i.scdn.co'
    || coverUrl.username || coverUrl.password || (coverUrl.port && coverUrl.port !== '443')) {
    return res.status(400).json({ error: 'La URL de portada de Spotify no es válida.' });
  }
  res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
  return res.redirect(302, coverUrl.href);
});

app.get('/api/youtube/search', async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const apiKey = process.env.YOUTUBE_API_KEY?.trim();
  if (!apiKey) return res.status(503).json({ error: 'La búsqueda de YouTube no está configurada en el servidor.' });
  if (query.length < 2 || query.length > 200) {
    return res.status(400).json({ error: 'Escribe un nombre de canción y artista válidos.' });
  }
  try {
    const response = await axios.get('https://www.googleapis.com/youtube/v3/search', {
      params: { part: 'snippet', type: 'video', maxResults: 8, q: query, key: apiKey },
      timeout: 15000
    });
    const searchItems = response.data.items || [];
    const videoIds = searchItems.map(item => item.id?.videoId).filter(Boolean);
    const detailsResponse = videoIds.length
      ? await axios.get('https://www.googleapis.com/youtube/v3/videos', {
        params: { part: 'contentDetails', id: videoIds.join(','), key: apiKey },
        timeout: 15000
      })
      : { data: { items: [] } };
    const formatDuration = value => {
      const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value || '');
      if (!match) return '';
      const totalSeconds = (Number(match[1] || 0) * 24 + Number(match[2] || 0)) * 3600
        + Number(match[3] || 0) * 60
        + Number(match[4] || 0);
      const hours = Math.floor(totalSeconds / 3600);
      const minutes = Math.floor((totalSeconds % 3600) / 60);
      const seconds = totalSeconds % 60;
      return hours
        ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
        : `${minutes}:${String(seconds).padStart(2, '0')}`;
    };
    const durations = new Map((detailsResponse.data.items || []).map(item => [
      item.id,
      formatDuration(item.contentDetails?.duration)
    ]));
    res.json(searchItems.map(item => ({
      id: item.id?.videoId || '',
      title: item.snippet?.title || '',
      channel: item.snippet?.channelTitle || '',
      thumbnail: item.snippet?.thumbnails?.medium?.url || item.snippet?.thumbnails?.default?.url || '',
      duration: durations.get(item.id?.videoId) || '',
      url: item.id?.videoId ? `https://www.youtube.com/watch?v=${item.id.videoId}` : ''
    })).filter(item => item.id && item.url));
  } catch (error) {
    console.error('No se pudo buscar en YouTube.', error.message || error);
    res.status(502).json({
      error: 'No se pudieron cargar los resultados de YouTube. Verifica la clave y la cuota de la API.'
    });
  }
});

app.get('/api/song-suggestions', async (_req, res) => {
  try {
    const suggestions = await SongSuggestion.find()
      .sort({ createdAt: -1 })
      .select('name artist coverUrl duration spotifyTrackId suggestedByName createdAt')
      .lean();
    res.json(suggestions);
  } catch (error) {
    console.error('No se pudieron cargar las sugerencias de canciones.', error);
    res.status(500).json({ error: 'No se pudieron cargar las sugerencias de canciones.' });
  }
});

app.post('/api/song-suggestions', async (req, res) => {
  try {
    const { name, artist } = req.body || {};
    if (typeof name !== 'string' || typeof artist !== 'string'
      || !name.trim() || !artist.trim()
      || name.trim().length > 200 || artist.trim().length > 200) {
      return res.status(400).json({ error: 'Indica una canción y un artista válidos (máximo 200 caracteres cada uno).' });
    }
    if (isSongSuggestionPlaceholder(name, artist)) {
      return res.status(400).json({ error: 'Reemplaza “Cancion” y “Artista” por el nombre real de la canción y su artista.' });
    }
    const normalizedName = name.trim();
    const normalizedArtist = artist.trim();
    const [existingSong, existingSuggestion] = await Promise.all([
      Song.findOne({ name: normalizedName, artist: normalizedArtist })
        .collation(songMetadataCollation())
        .select('_id')
        .lean(),
      SongSuggestion.findOne({ name: normalizedName, artist: normalizedArtist })
        .collation(songMetadataCollation())
        .select('_id')
        .lean()
    ]);
    if (existingSong || existingSuggestion) {
      return res.status(409).json({ error: 'Ya existe una sugerencia o canción con este mismo nombre y artista.' });
    }
    const suggestion = await SongSuggestion.create({
      name: normalizedName,
      artist: normalizedArtist,
      suggestedBy: req.user._id,
      suggestedByName: req.user.username
    });
    realtimeIo?.emit('songSuggestionsChanged');
    res.status(201).json(suggestion);
  } catch (error) {
    console.error('No se pudo guardar la sugerencia de canción.', error);
    res.status(500).json({ error: 'No se pudo guardar la sugerencia de canción.' });
  }
});

app.delete('/api/song-suggestions/:id', async (req, res) => {
  try {
    if (!await authorizePermission(res, req.user, 'delete_songs')) return;
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: 'La sugerencia no es válida.' });
    }
    const suggestion = await SongSuggestion.findByIdAndDelete(req.params.id);
    if (!suggestion) return res.status(404).json({ error: 'La sugerencia ya no existe.' });
    realtimeIo?.emit('songSuggestionsChanged');
    res.json({ success: true });
  } catch (error) {
    console.error('No se pudo eliminar la sugerencia de canción.', error);
    res.status(500).json({ error: 'No se pudo eliminar la sugerencia de canción.' });
  }
});

app.post('/api/song-suggestions/:id/complete', async (req, res) => {
  try {
    if (!await authorizePermission(res, req.user, 'edit_songs')) return;
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: 'La sugerencia no es válida.' });
    }
    const suggestion = await SongSuggestion.findByIdAndDelete(req.params.id);
    if (!suggestion) return res.status(404).json({ error: 'La sugerencia ya no existe.' });
    realtimeIo?.emit('songSuggestionsChanged');
    res.json({ success: true });
  } catch (error) {
    console.error('No se pudo cerrar la sugerencia de canción.', error);
    res.status(500).json({ error: 'No se pudo cerrar la sugerencia de canción.' });
  }
});

app.post('/api/songs', upload.fields([{ name: 'mp3' }, { name: 'cover' }]), async (req, res) => {
  try {
    if (!await authorizePermission(res, req.user, 'edit_songs')) return;
    if (process.env.NODE_ENV === 'production' && req.body.ytLink) {
      return res.status(400).json({
        error: 'La web no descarga audio de YouTube en el servidor para evitar consumo de Render. Usa la aplicación de escritorio o sube un archivo MP3.'
      });
    }
    const songName = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    const songArtist = typeof req.body.artist === 'string' ? req.body.artist.trim() : '';
    if (!songName || !songArtist) {
      return res.status(400).json({ error: 'Indica el nombre de la canción y su artista.' });
    }
    if (isSongSuggestionPlaceholder(songName, songArtist)) {
      return res.status(400).json({ error: 'Reemplaza “Cancion” y “Artista” por el nombre real de la canción y su artista.' });
    }
    const songId = req.body.id && req.body.id !== 'undefined' ? req.body.id : null;
    if (songId && !isValidObjectId(songId)) {
      return res.status(400).json({ error: 'La canción que intentas editar no es válida.' });
    }
    const duplicateSong = await Song.findOne({
      name: songName,
      artist: songArtist,
      ...(songId ? { _id: { $ne: songId } } : {})
    })
      .collation(songMetadataCollation())
      .select('_id')
      .lean();
    if (duplicateSong) {
      return res.status(409).json({ error: 'Ya existe una canción con este mismo nombre y artista.' });
    }
    let lyricColors;
    let lyricColorAssignments;
    try {
      lyricColors = req.body.lyricColors === undefined
        ? undefined
        : JSON.parse(req.body.lyricColors);
      lyricColorAssignments = req.body.lyricColorAssignments === undefined
        ? undefined
        : JSON.parse(req.body.lyricColorAssignments);
    } catch {
      return res.status(400).json({ error: 'La personalización de color de las letras no tiene un formato válido.' });
    }
    if ((lyricColors === undefined) !== (lyricColorAssignments === undefined)) {
      return res.status(400).json({ error: 'La paleta y las asignaciones de color de las letras deben enviarse juntas.' });
    }
    const isHexColor = value => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
    const isSongColor = value => typeof value === 'string' && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(value);
    if (req.body.color !== undefined && !isSongColor(req.body.color)) {
      return res.status(400).json({ error: 'El color de la canción no es válido.' });
    }
    let spotifyCoverUrl = '';
    if (req.body.coverUrl) {
      try {
        const parsedCoverUrl = new URL(req.body.coverUrl);
        if (parsedCoverUrl.protocol !== 'https:' || parsedCoverUrl.hostname !== 'i.scdn.co') {
          throw new Error('Host de portada no válido.');
        }
        spotifyCoverUrl = parsedCoverUrl.toString();
      } catch {
        return res.status(400).json({ error: 'La URL de la portada de Spotify no es válida.' });
      }
    }
    if (lyricColors !== undefined && (
      !Array.isArray(lyricColors)
      || !lyricColors.every(isHexColor)
      || new Set(lyricColors.map(color => color.toLowerCase())).size !== lyricColors.length
    )) {
      return res.status(400).json({ error: 'La paleta de colores de las letras no es válida.' });
    }
    if (lyricColorAssignments !== undefined && (
      !lyricColorAssignments
      || typeof lyricColorAssignments !== 'object'
      || Array.isArray(lyricColorAssignments)
      || Object.entries(lyricColorAssignments).some(([lineKey, words]) => (
        !/^\d+:\d+(?:\.\d+)?$/.test(lineKey)
        || !words
        || typeof words !== 'object'
        || Array.isArray(words)
        || Object.entries(words).some(([wordIndex, color]) => (
          !/^\d+$/.test(wordIndex)
          || (color !== 'default' && (
            !isHexColor(color)
            || !lyricColors.some(paletteColor => paletteColor.toLowerCase() === color.toLowerCase())
          ))
        ))
      ))
    )) {
      return res.status(400).json({ error: 'Las asignaciones de color de las letras no son válidas.' });
    }
    let pathUrl = req.body.existingPath || '';
    let coverUrl = req.body.existingCover || '';

    if (req.body.ytLink) {
      const { buffer, title } = await downloadYoutubeAudio(req.body.ytLink);
      const fileObject = {
        buffer,
        originalname: sanitizeAudioFileName(req.body.fileName, title || 'Cancion_YT'),
        mimetype: 'audio/mpeg'
      };
      pathUrl = await uploadToDrive(fileObject);
    } else if (req.files['mp3']) {
      const uploadedFile = req.files['mp3'][0];
      if (req.body.fileName) {
        uploadedFile.originalname = sanitizeAudioFileName(
          req.body.fileName,
          uploadedFile.originalname,
          path.extname(uploadedFile.originalname) || '.mp3'
        );
      }
      pathUrl = await uploadToDrive(uploadedFile);
    }

    if (req.files['cover']) coverUrl = await uploadToDrive(req.files['cover'][0]);
    else if (spotifyCoverUrl) coverUrl = spotifyCoverUrl;

    const songData = {
      name: songName,
      artist: songArtist,
      color: req.body.color || '#ffffff',
      lyrics: req.body.lyrics,
      lyricsReady: req.body.lyricsReady === 'true',
      duration: Math.max(0, Number(req.body.duration) || 0),
      path: pathUrl,
      cover: coverUrl,
      ...(lyricColors !== undefined ? { lyricColors } : {}),
      ...(lyricColorAssignments !== undefined ? { lyricColorAssignments } : {})
    };

    let savedSong;
    const editorId = req.user._id;
    if (req.body.id && req.body.id !== 'undefined') {
      songData.editedBy = editorId || undefined;
      songData.editedAt = new Date();
      savedSong = await Song.findByIdAndUpdate(req.body.id, { $set: songData }, { returnDocument: 'after', runValidators: true })
        .populate('addedBy', 'username profilePhoto')
        .populate('editedBy', 'username profilePhoto');
      if (!savedSong) return res.status(404).json({ error: 'Canción no encontrada' });
      if (editorId) await User.findByIdAndUpdate(editorId, { $inc: { 'stats.songsEdited': 1 } });
    } else {
      const newSong = new Song({
        ...songData,
        addedBy: editorId || undefined,
        editedBy: editorId || undefined,
        addedAt: new Date(),
        editedAt: new Date()
      });

      savedSong = await newSong.save();
      if (editorId) await User.findByIdAndUpdate(editorId, { $inc: { 'stats.songsAdded': 1 } });
    }
    
      if (editorId) emitUserStatsChanged(editorId);
      realtimeIo?.emit('songCatalogChanged');
    res.json(savedSong);
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.patch('/api/songs/:id/duration', async (req, res) => {
  try {
    if (!await authorizePermission(res, req.user, 'edit_songs')) return;
    const duration = Math.max(0, Number(req.body.duration) || 0);
    if (!isValidObjectId(req.params.id) || duration <= 0) {
      return res.status(400).json({ error: 'Duración no válida' });
    }
    const editorId = req.user._id;
    const song = await Song.findByIdAndUpdate(
      req.params.id,
      { $set: { duration } },
      { returnDocument: 'after', runValidators: true }
    ).select('_id duration');
    if (!song) return res.status(404).json({ error: 'Canción no encontrada' });

    const playlists = await Playlist.find({ tracks: song._id }).select('tracks');
    await Promise.all(playlists.map(async playlist => {
      const songs = await Song.find({ _id: { $in: playlist.tracks } }).select('duration');
      const playlistDuration = songs.reduce((total, item) => total + Math.max(0, Number(item.duration) || 0), 0);
      await Playlist.updateOne({ _id: playlist._id }, { $set: { duration: playlistDuration, updatedAt: new Date() } });
    }));
    if (editorId) emitUserStatsChanged(editorId);
    realtimeIo?.emit('songCatalogChanged');
    res.json(song);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/songs/:id', async (req, res) => {
  try {
    if (!await authorizePermission(res, req.user, 'delete_songs')) return;
    const { id } = req.params;
    const { confirmationName } = req.body || {};
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'Canción no válida' });
    if (typeof confirmationName !== 'string' || !confirmationName.trim()) {
      return res.status(400).json({ error: 'Escribe el nombre exacto de la canción para confirmar su eliminación.' });
    }
    const song = await Song.findById(id).select('name');
    if (!song) return res.status(404).json({ error: 'Canción no encontrada' });
    if (confirmationName.trim() !== String(song.name || '').trim()) {
      return res.status(400).json({ error: 'El nombre escrito no coincide con la canción que intentas eliminar.' });
    }
    const deletedSong = await Song.findOneAndDelete({ _id: id, name: song.name });
    if (!deletedSong) {
      return res.status(409).json({ error: 'La canción cambió mientras se confirmaba. Vuelve a revisar su nombre e inténtalo otra vez.' });
    }
    const affectedPlaylists = await Playlist.find({ tracks: id }).select('tracks');
    await Playlist.updateMany({}, { $pull: { tracks: id, trackDetails: { songId: id } } });
    await Promise.all(affectedPlaylists.map(async playlist => {
      const remainingTracks = playlist.tracks.filter(trackId => String(trackId) !== String(id));
      const songs = remainingTracks.length
        ? await Song.find({ _id: { $in: remainingTracks } }).select('duration')
        : [];
      const duration = songs.reduce((total, song) => total + Math.max(0, Number(song.duration) || 0), 0);
      await Playlist.updateOne({ _id: playlist._id }, { $set: { duration, updatedAt: new Date() } });
    }));
    realtimeIo?.emit('songCatalogChanged');
    res.json({ success: true, message: 'Canción eliminada correctamente' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/playlists', async (req, res) => {
  try {
    const profileUserId = req.query.profileUserId ? normalizeUserId(req.query.profileUserId) : null;
    if (req.query.profileUserId && (!profileUserId || !isValidObjectId(profileUserId))) {
      return res.status(400).json({ error: 'Perfil no válido' });
    }
    if (profileUserId && !(await User.exists({ _id: profileUserId }))) {
      return res.status(404).json({ error: 'Perfil no encontrado' });
    }
    const requestUserData = !profileUserId && req.user?._id
      ? await User.findById(req.user._id).select('savedPlaylists').lean()
      : null;
    const playlistQuery = profileUserId
      ? { $or: [{ userId: profileUserId }, { sharedWith: profileUserId }] }
      : req.user?._id
        ? {
          $or: [
            { userId: req.user._id },
            { sharedWith: req.user._id },
            { id: { $in: requestUserData?.savedPlaylists || [] } }
          ]
        }
        : {};
    const playlists = await Playlist.find(playlistQuery)
      .select('id name desc photo tracks trackDetails duration userId sharedWith createdAt updatedAt spotifyPlaylistId spotifyOwnerId spotifyOwnerName spotifyOwnerPhoto spotifyOwnerUrl spotifyCollaborative spotifySnapshotId spotifyCheckedAt spotifyTracks')
      .populate({
        path: 'tracks',
        select: 'name artist cover path color duration addedBy editedBy addedAt editedAt',
        populate: [
          { path: 'addedBy', select: 'username profilePhoto' },
          { path: 'editedBy', select: 'username profilePhoto' }
        ]
      })
      .populate({
        path: 'spotifyTracks.songId',
        select: 'name artist cover path color duration addedBy editedBy addedAt editedAt',
        populate: [
          { path: 'addedBy', select: 'username profilePhoto' },
          { path: 'editedBy', select: 'username profilePhoto' }
        ]
      })
      .populate({ path: 'userId', select: 'username profilePhoto' })
      .populate({ path: 'sharedWith', select: 'username profilePhoto' })
      .populate({ path: 'trackDetails.addedBy', select: 'username profilePhoto' })
      .populate({ path: 'trackDetails.editedBy', select: 'username profilePhoto' })
      .lean();

    const playlistIds = playlists.map(playlist => playlist.id).filter(Boolean);
    const savedCounts = playlistIds.length
      ? await User.aggregate([
        { $match: { savedPlaylists: { $in: playlistIds } } },
        { $unwind: '$savedPlaylists' },
        { $match: { savedPlaylists: { $in: playlistIds } } },
        { $group: { _id: { userId: '$_id', playlistId: '$savedPlaylists' } } },
        { $group: { _id: '$_id.playlistId', count: { $sum: 1 } } }
      ])
      : [];
    const savedCountByPlaylistId = new Map(savedCounts.map(item => [String(item._id), item.count]));
    playlists.forEach(playlist => {
      playlist.savedCount = savedCountByPlaylistId.get(String(playlist.id)) || 0;
    });
    const spotifyIdentityIds = playlists.flatMap(playlist => [
      playlist.spotifyOwnerId,
      ...(playlist.spotifyTracks || []).map(track => track.spotifyAddedById)
    ]).filter(Boolean);
    const linkedSpotifyUsers = await getUniqueLinkedAmgcSpotifyUsers(spotifyIdentityIds);
    const publicProfileIdsToResolve = [...new Set(playlists.flatMap(playlist => {
      if (!playlist.spotifyPlaylistId) return [];
      const missingProfileIds = [];
      const linkedOwner = linkedSpotifyUsers.get(playlist.spotifyOwnerId);
      if (playlist.spotifyOwnerId && !linkedOwner && (
        !getSpotifyDisplayName(playlist.spotifyOwnerName, playlist.spotifyOwnerId)
        || !getSpotifyProfileImageUrl(playlist.spotifyOwnerPhoto)
      )) {
        missingProfileIds.push(playlist.spotifyOwnerId);
      }
      (playlist.spotifyTracks || []).forEach(track => {
        const spotifyId = track.spotifyAddedById;
        if (!spotifyId || linkedSpotifyUsers.has(spotifyId)) return;
        if (
          !getSpotifyDisplayName(track.spotifyAddedByName, spotifyId)
          || !getSpotifyProfileImageUrl(track.spotifyAddedByPhoto)
        ) {
          missingProfileIds.push(spotifyId);
        }
      });
      return missingProfileIds;
    }))];
    let spotifyPublicProfiles = new Map();
    if (publicProfileIdsToResolve.length && req.user?._id) {
      const profileLookupUser = await User.findById(req.user._id)
        .select('+spotify.refreshTokenEncrypted')
        .lean();
      if (profileLookupUser?.spotify?.refreshTokenEncrypted) {
        spotifyPublicProfiles = await getSpotifyUserProfiles(profileLookupUser, publicProfileIdsToResolve);
      }
    }
    
    await Promise.all(playlists.map(async pl => {
      const calculatedDuration = pl.spotifyPlaylistId
        ? (pl.spotifyTracks || []).reduce((total, track) => total + Math.max(0, Number(track.duration) || 0), 0)
        : (pl.tracks || []).reduce((total, song) => (
        total + Math.max(0, Number(song.duration) || 0)
      ), 0);
      if (calculatedDuration !== Number(pl.duration) || (calculatedDuration > 0 && !pl.duration)) {
        pl.duration = calculatedDuration;
        await Playlist.updateOne({ _id: pl._id }, { $set: { duration: calculatedDuration, updatedAt: new Date() } });
      }
    }));

    const playlistsWithProxy = playlists.map(pl => {
      const plObj = pl;
      plObj.ownerName = plObj.userId && plObj.userId.username ? plObj.userId.username : 'Desconocido';
      plObj.ownerId = plObj.userId ? String(plObj.userId._id || plObj.userId) : null;
      plObj.ownerPhoto = plObj.userId?.profilePhoto || '';
      if (plObj.ownerPhoto && plObj.ownerPhoto.includes('drive.google.com')) {
        plObj.ownerPhoto = `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(plObj.ownerPhoto)}`;
      }
      plObj.sharedWith = Array.isArray(plObj.sharedWith)
        ? plObj.sharedWith.map(u => {
          const profilePhoto = u.profilePhoto && u.profilePhoto.includes('drive.google.com')
            ? `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(u.profilePhoto)}`
            : u.profilePhoto || '';
          return { _id: String(u._id), username: u.username, profilePhoto };
        })
        : [];
      if (plObj.spotifyPlaylistId) {
        const linkedOwner = linkedSpotifyUsers.get(plObj.spotifyOwnerId);
        const spotifyOwnerPublicProfile = spotifyPublicProfiles.get(plObj.spotifyOwnerId);
        const linkedOwnerPhoto = linkedOwner?.profilePhoto
          ? (linkedOwner.profilePhoto.includes('drive.google.com')
            ? `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(linkedOwner.profilePhoto)}`
            : linkedOwner.profilePhoto)
          : '';
        const spotifyOwnerAttribution = linkedOwner?.username
          || getSpotifyDisplayName(plObj.spotifyOwnerName, plObj.spotifyOwnerId)
          || spotifyOwnerPublicProfile?.name
          || 'Dueño de Spotify';
        const ownerProfilePhoto = linkedOwner
          ? linkedOwnerPhoto
          : getSpotifyProfileImageUrl(plObj.spotifyOwnerPhoto) || spotifyOwnerPublicProfile?.photoUrl || '';
        const ownerProfileUrl = linkedOwner
          ? ''
          : getSpotifyProfileUrl(
            plObj.spotifyOwnerId,
            plObj.spotifyOwnerUrl || spotifyOwnerPublicProfile?.profileUrl
          );
        const spotifyParticipants = new Map();
        const addSpotifyParticipant = (spotifyId, storedName, storedPhoto, storedUrl) => {
          if (!spotifyId || spotifyParticipants.has(spotifyId)) return;
          const linkedUser = linkedSpotifyUsers.get(spotifyId);
          const publicProfile = spotifyPublicProfiles.get(spotifyId);
          const linkedPhoto = linkedUser?.profilePhoto
            ? (linkedUser.profilePhoto.includes('drive.google.com')
              ? `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(linkedUser.profilePhoto)}`
              : linkedUser.profilePhoto)
            : '';
          spotifyParticipants.set(spotifyId, {
            spotifyId,
            name: linkedUser?.username
              || getSpotifyDisplayName(storedName, spotifyId)
              || publicProfile?.name
              || (spotifyId === plObj.spotifyOwnerId ? 'Dueño de Spotify' : 'Usuario de Spotify'),
            photoUrl: linkedUser
              ? linkedPhoto
              : getSpotifyProfileImageUrl(storedPhoto) || publicProfile?.photoUrl || '',
            url: linkedUser
              ? ''
              : getSpotifyProfileUrl(spotifyId, storedUrl || publicProfile?.profileUrl),
            userId: linkedUser?._id || '',
            username: linkedUser?.username || ''
          });
        };
        addSpotifyParticipant(
          plObj.spotifyOwnerId,
          plObj.spotifyOwnerName,
          plObj.spotifyOwnerPhoto,
          plObj.spotifyOwnerUrl
        );
        (plObj.spotifyTracks || [])
          .slice()
          .sort((left, right) => Number(left.position) - Number(right.position))
          .forEach(entry => addSpotifyParticipant(
            entry.spotifyAddedById,
            entry.spotifyAddedByName,
            entry.spotifyAddedByPhoto,
            entry.spotifyAddedByUrl
          ));
        plObj.spotifyParticipants = [...spotifyParticipants.values()];
        plObj.playlistItems = (plObj.spotifyTracks || [])
          .slice()
          .sort((left, right) => Number(left.position) - Number(right.position))
          .map(entry => {
            const ownerFallback = !entry.spotifyAddedById && !entry.spotifyAddedByName;
            const linkedContributor = ownerFallback
              ? linkedOwner
              : linkedSpotifyUsers.get(entry.spotifyAddedById);
            const addedByPublicProfile = spotifyPublicProfiles.get(entry.spotifyAddedById);
            const storedAddedByName = entry.spotifyAddedByName !== entry.spotifyAddedById
              ? entry.spotifyAddedByName
              : '';
            const name = linkedContributor?.username
              || (ownerFallback
                ? spotifyOwnerAttribution
                : storedAddedByName
                  || addedByPublicProfile?.name
                  || (entry.spotifyAddedById ? 'Usuario de Spotify' : 'No informado por Spotify'));
            const spotifyAddedByName = ownerFallback ? `${name} (dueño)` : name;
            const linkedContributorPhoto = linkedContributor?.profilePhoto
              ? (linkedContributor.profilePhoto.includes('drive.google.com')
                ? `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(linkedContributor.profilePhoto)}`
                : linkedContributor.profilePhoto)
              : '';
            const spotifyAddedByProfile = {
              userId: linkedContributor?._id || '',
              username: linkedContributor?.username || '',
              photoUrl: linkedContributor ? linkedContributorPhoto : ownerFallback
                ? ownerProfilePhoto
                : getSpotifyProfileImageUrl(entry.spotifyAddedByPhoto)
                  || addedByPublicProfile?.photoUrl
                  || '',
              url: linkedContributor ? '' : ownerFallback
                ? ownerProfileUrl
                : getSpotifyProfileUrl(
                  entry.spotifyAddedById,
                  entry.spotifyAddedByUrl || addedByPublicProfile?.profileUrl
                ),
              ownerFallback
            };
            const song = entry.songId?._id ? entry.songId : null;
            if (song) {
              return {
                ...song,
                addedByName: spotifyAddedByName,
                addedAt: entry.spotifyAddedAt || '',
                spotifyAddedById: entry.spotifyAddedById || '',
                spotifyAddedByName,
                spotifyAddedByProfile,
                spotifyAddedAt: entry.spotifyAddedAt || '',
                spotifyTrackId: entry.spotifyTrackId,
                spotifyPosition: entry.position
              };
            }
            return {
              _id: `spotify-${plObj.id}-${entry.position}`,
              name: entry.name,
              artist: entry.artist,
              album: entry.album,
              cover: entry.coverUrl,
              duration: entry.duration,
              spotifyTrackId: entry.spotifyTrackId,
              spotifyPosition: entry.position,
              addedByName: spotifyAddedByName,
              addedAt: entry.spotifyAddedAt || '',
              spotifyAddedById: entry.spotifyAddedById || '',
              spotifyAddedByName,
              spotifyAddedByProfile,
              spotifyAddedAt: entry.spotifyAddedAt || '',
              spotifyUnavailable: true
            };
          });
      }
      
      if (plObj.photo && plObj.photo.includes('drive.google.com')) {
        plObj.photo = `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(plObj.photo)}`;
      }

      if (plObj.tracks && plObj.tracks.length > 0) {
        plObj.tracks = plObj.tracks.map(song => {
          const detail = (plObj.trackDetails || []).find(item => String(item.songId) === String(song._id));
          if (detail) {
            song.addedBy = detail.addedBy || song.addedBy;
            song.addedAt = detail.addedAt || song.addedAt;
            song.editedBy = detail.editedBy || song.editedBy;
            song.editedAt = detail.editedAt || song.editedAt;
          }
          if (song.path && song.path.includes('drive.google.com')) {
            song.path = `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(song.path)}`;
          }
          if (song.cover && song.cover.includes('drive.google.com')) {
            song.cover = `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(song.cover)}`;
          }
          for (const contributor of [song.addedBy, song.editedBy]) {
            if (contributor?.profilePhoto && contributor.profilePhoto.includes('drive.google.com')) {
              contributor.profilePhoto = `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(contributor.profilePhoto)}`;
            }
          }
          return song;
        });
      }
      if (Array.isArray(plObj.playlistItems)) {
        plObj.playlistItems.forEach(item => {
          if (item.path && item.path.includes('drive.google.com')) {
            item.path = `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(item.path)}`;
          }
          if (item.cover && item.cover.includes('drive.google.com')) {
            item.cover = `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(item.cover)}`;
          }
          for (const contributor of [item.addedBy, item.editedBy]) {
            if (contributor?.profilePhoto && contributor.profilePhoto.includes('drive.google.com')) {
              contributor.profilePhoto = `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(contributor.profilePhoto)}`;
            }
          }
        });
      }
      return plObj;
    });

    res.json(playlistsWithProxy);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/playlists/:id/saves', async (req, res) => {
  try {
    const playlist = await Playlist.findOne({ id: req.params.id }).select('id').lean();
    if (!playlist) return res.status(404).json({ error: 'Playlist no encontrada' });
    const savers = await User.find({ savedPlaylists: playlist.id })
      .select('username profilePhoto')
      .sort({ username: 1 })
      .lean();
    res.json({
      count: savers.length,
      users: savers.map(user => ({
        _id: String(user._id),
        username: user.username,
        profilePhoto: user.profilePhoto && user.profilePhoto.includes('drive.google.com')
          ? `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(user.profilePhoto)}`
          : user.profilePhoto || ''
      }))
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/playlists', upload.single('photo'), async (req, res) => {
  try {
    const { id, name, desc } = req.body;
    const userId = normalizeUserId(req.body.userId);
    if (!userId || !isValidObjectId(userId) || !(await requireUser(userId))) {
      return res.status(401).json({ error: 'Usuario no válido' });
    }
    const existingPlaylist = id
      ? await Playlist.findOne({ id }).select('userId sharedWith tracks trackDetails spotifyPlaylistId')
      : null;
    if (existingPlaylist?.spotifyPlaylistId) {
      return res.status(409).json({ error: 'Esta playlist se mantiene sincronizada desde Spotify y no se puede editar aquí.' });
    }
    const canEditExisting = existingPlaylist && (
      String(existingPlaylist.userId) === String(userId)
      || existingPlaylist.sharedWith.some(sharedUserId => String(sharedUserId) === String(userId))
    );
    if (existingPlaylist && !canEditExisting) {
      return res.status(403).json({ error: 'Solo el propietario o un integrante puede editar esta playlist' });
    }
    
    let tracks = req.body.tracks;
    if (typeof tracks === 'string') {
      try { tracks = JSON.parse(tracks); } catch { tracks = []; }
    }

    let photoUrl = req.body.photo || req.body.existingPhoto || '';

    if (req.file) {
      photoUrl = await uploadToDrive(req.file);
    }

    const trackIds = Array.isArray(tracks) ? tracks.map(track => (
      typeof track === 'object' && track !== null ? track._id || track.id : track
    )).filter(Boolean).map(trackId => String(trackId)) : [];
    let incomingTrackDetails = req.body.trackDetails;
    if (typeof incomingTrackDetails === 'string') {
      try { incomingTrackDetails = JSON.parse(incomingTrackDetails); } catch { incomingTrackDetails = []; }
    }
    const detailsBySongId = new Map(
      (Array.isArray(incomingTrackDetails) ? incomingTrackDetails : []).map(detail => [
        String(detail.songId || detail._id || detail.id),
        detail
      ])
    );
    const previousDetails = new Map((existingPlaylist?.trackDetails || []).map(detail => [String(detail.songId), detail]));
    const trackDetails = Array.isArray(tracks) ? tracks.map(track => {
      const songId = typeof track === 'object' && track !== null ? track._id || track.id : track;
      if (!songId) return null;
      const incoming = typeof track === 'object' && track !== null ? track : {};
      const submittedDetail = detailsBySongId.get(String(songId)) || {};
      const previous = previousDetails.get(String(songId));
      const wasAlreadyInPlaylist = existingPlaylist?.tracks?.some(existingTrackId => (
        String(existingTrackId) === String(songId)
      ));
      const isNewTrack = !wasAlreadyInPlaylist;
      return {
        songId,
        addedBy: isNewTrack ? userId : previous?.addedBy,
        addedAt: isNewTrack ? new Date() : previous?.addedAt,
        editedBy: submittedDetail.editedBy?._id || submittedDetail.editedBy
          || incoming.editedBy?._id || incoming.editedBy || previous?.editedBy,
        editedAt: submittedDetail.editedAt || incoming.editedAt || previous?.editedAt
      };
    }).filter(Boolean) : [];
    const songs = trackIds.length
      ? await Song.find({ _id: { $in: trackIds } }).select('duration')
      : [];
    const calculatedDuration = songs.reduce((total, song) => (
      total + Math.max(0, Number(song.duration) || 0)
    ), 0);
    const duration = calculatedDuration;
    const updateDoc = {
      name,
      desc,
      photo: photoUrl,
      tracks: trackIds,
      trackDetails,
      duration,
      updatedAt: new Date(),
      userId: existingPlaylist?.userId || userId
    };

    const newPl = await Playlist.findOneAndUpdate(
      { id: id || new mongoose.Types.ObjectId().toString() }, 
      updateDoc,
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    );
    if (!existingPlaylist && userId) {
      await User.findByIdAndUpdate(userId, { $inc: { 'stats.playlistsCreated': 1 } });
      emitUserStatsChanged(userId);
    }
    emitPlaylistChanged(newPl, userId);
    res.json(newPl);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function emitPlaylistChanged(playlist, changedBy) {
  if (!realtimeIo || !playlist) return;
  const recipients = new Set([
    String(playlist.userId),
    ...(playlist.sharedWith || []).map(memberId => String(memberId))
  ]);
  recipients.forEach(recipientId => {
    realtimeIo.to(`user:${recipientId}`).emit('playlistChanged', {
      playlistId: playlist.id,
      changedBy
    });
  });
}

app.post('/api/playlists/:id/tracks', async (req, res) => {
  try {
    const userId = normalizeUserId(req.body.userId);
    const songId = normalizeUserId(req.body.songId);
    if (!isValidObjectId(userId) || !isValidObjectId(songId)) {
      return res.status(400).json({ error: 'Usuario o canción no válidos' });
    }
    const targetPlaylist = await Playlist.findOne({ id: req.params.id })
      .select('userId sharedWith spotifyPlaylistId');
    if (!targetPlaylist) return res.status(404).json({ error: 'Playlist no encontrada' });
    if (targetPlaylist.spotifyPlaylistId) {
      return res.status(409).json({ error: 'Esta playlist se mantiene sincronizada desde Spotify.' });
    }
    if (
      String(targetPlaylist.userId) !== String(userId)
      && !targetPlaylist.sharedWith.some(memberId => String(memberId) === String(userId))
    ) {
      return res.status(403).json({ error: 'No tienes permiso para editar esta playlist' });
    }
    const song = await Song.findById(songId).select('duration').lean();
    if (!song) return res.status(404).json({ error: 'Canción no encontrada' });
    const addedAt = new Date();
    const songDuration = Math.max(0, Number(song.duration) || 0);

    const updated = await Playlist.findOneAndUpdate(
      {
        id: req.params.id,
        $or: [{ userId }, { sharedWith: userId }],
        tracks: { $ne: songId }
      },
      {
        $addToSet: { tracks: songId },
        $push: { trackDetails: { songId, addedBy: userId, addedAt } },
        $inc: { duration: songDuration },
        $set: { updatedAt: addedAt }
      },
      { returnDocument: 'after', projection: 'id userId sharedWith duration' }
    );
    if (!updated) {
      const existing = await Playlist.findOne({ id: req.params.id }).select('tracks');
      if (!existing) return res.status(404).json({ error: 'Playlist no encontrada' });
      if (existing.tracks.some(track => String(track) === String(songId))) {
        return res.status(409).json({ error: 'La canción ya está en la playlist' });
      }
      return res.status(403).json({ error: 'No tienes permiso para editar esta playlist' });
    }

    emitPlaylistChanged(updated, userId);
    res.json({ success: true, duration: updated.duration });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/playlists/:id/tracks/:songId', async (req, res) => {
  try {
    const userId = normalizeUserId(req.body.userId);
    const songId = normalizeUserId(req.params.songId);
    if (!isValidObjectId(userId) || !isValidObjectId(songId)) {
      return res.status(400).json({ error: 'Usuario o canción no válidos' });
    }
    const playlist = await Playlist.findOne({ id: req.params.id })
      .select('userId sharedWith tracks spotifyPlaylistId');
    if (!playlist) return res.status(404).json({ error: 'Playlist no encontrada' });
    if (playlist.spotifyPlaylistId) {
      return res.status(409).json({ error: 'Esta playlist se mantiene sincronizada desde Spotify.' });
    }
    const canEdit = String(playlist.userId) === String(userId)
      || playlist.sharedWith.some(memberId => String(memberId) === String(userId));
    if (!canEdit) return res.status(403).json({ error: 'No tienes permiso para editar esta playlist' });
    if (!playlist.tracks.some(track => String(track) === String(songId))) {
      return res.status(404).json({ error: 'La canción ya no está en la playlist' });
    }

    const song = await Song.findById(songId).select('duration').lean();
    if (!song) return res.status(404).json({ error: 'Canción no encontrada' });
    const removedAt = new Date();
    const updated = await Playlist.findOneAndUpdate({
      id: req.params.id,
      tracks: songId
    },
      {
        $pull: {
          tracks: songId,
          trackDetails: { songId }
        },
        $inc: { duration: -Math.max(0, Number(song.duration) || 0) },
        $set: { updatedAt: removedAt }
      },
      { returnDocument: 'after', projection: 'id userId sharedWith duration' }
    );
    if (!updated) return res.status(404).json({ error: 'La canción ya no está en la playlist' });

    emitPlaylistChanged(updated, userId);
    res.json({ success: true, playlist: { id: updated.id, duration: updated.duration } });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/playlists/:id/save', async (req, res) => {
  try {
    const userId = normalizeUserId(req.body.userId);
    if (!userId || !isValidObjectId(userId)) return res.status(400).json({ error: 'Falta el usuario' });
    if (!(await requireUser(userId))) return res.status(404).json({ error: 'Usuario no encontrado' });
    const playlist = await Playlist.findOne({ id: req.params.id }).select('id userId sharedWith');
    if (!playlist) return res.status(404).json({ error: 'Playlist no encontrada' });
    if (String(playlist.userId) === String(userId)) {
      return res.status(400).json({ error: 'El propietario ya tiene esta playlist' });
    }
    await User.updateOne(
      { _id: userId, savedPlaylists: { $ne: playlist.id } },
      {
        $addToSet: { savedPlaylists: playlist.id },
        $inc: { 'stats.playlistsSaved': 1 }
      }
    );
    const updatedUser = await User.findById(userId).select('savedPlaylists').lean();
    const savedCount = await User.countDocuments({ savedPlaylists: playlist.id });
    const saver = await User.findById(userId).select('username profilePhoto').lean();
    emitUserStatsChanged(userId);
    realtimeIo?.to(`user:${userId}`).emit('playlistsChanged');
    realtimeIo?.emit('playlistSavesChanged', {
      playlistId: playlist.id,
      savedCount,
      saved: true,
      user: saver ? {
        _id: String(saver._id),
        username: saver.username,
        profilePhoto: saver.profilePhoto && saver.profilePhoto.includes('drive.google.com')
          ? `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(saver.profilePhoto)}`
          : saver.profilePhoto || ''
      } : null
    });
    res.json({ success: true, savedPlaylists: updatedUser?.savedPlaylists || [], savedCount });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/playlists/:id/save', async (req, res) => {
  try {
    const userId = normalizeUserId(req.body.userId);
    if (!userId || !isValidObjectId(userId)) return res.status(400).json({ error: 'Falta el usuario' });
    if (!(await requireUser(userId))) return res.status(404).json({ error: 'Usuario no encontrado' });
    const playlist = await Playlist.findOne({ id: req.params.id });
    if (!playlist) return res.status(404).json({ error: 'Playlist no encontrada' });
    if (String(playlist.userId) === String(userId)) {
      return res.status(400).json({ error: 'El propietario no puede quitar su propia playlist' });
    }
    const updateResult = await User.updateOne(
      { _id: userId, savedPlaylists: playlist.id },
      {
        $pull: { savedPlaylists: playlist.id },
        $inc: { 'stats.playlistsSaved': -1 }
      }
    );
    if (!updateResult.modifiedCount) {
      return res.status(403).json({ error: 'No tienes guardada esta playlist' });
    }
    const updatedUser = await User.findById(userId).select('savedPlaylists').lean();
    const savedCount = await User.countDocuments({ savedPlaylists: playlist.id });
    const saver = await User.findById(userId).select('username profilePhoto').lean();
    emitUserStatsChanged(userId);
    realtimeIo?.to(`user:${userId}`).emit('playlistsChanged');
    realtimeIo?.emit('playlistSavesChanged', {
      playlistId: playlist.id,
      savedCount,
      saved: false,
      user: saver ? {
        _id: String(saver._id),
        username: saver.username,
        profilePhoto: saver.profilePhoto && saver.profilePhoto.includes('drive.google.com')
          ? `${req.protocol}://${req.get('host')}/api/media/${extractDriveId(saver.profilePhoto)}`
          : saver.profilePhoto || ''
      } : null
    });
    res.json({ success: true, savedPlaylists: updatedUser?.savedPlaylists || [], savedCount });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/playlists/:id/share', async (req, res) => {
  try {
    const { id } = req.params;
    const { fromUserId, friendId } = req.body;
    if (!fromUserId || !friendId || !isValidObjectId(fromUserId) || !isValidObjectId(friendId)) {
      return res.status(400).json({ error: 'Faltan datos para compartir la playlist' });
    }

    const playlist = await Playlist.findOne({ id });
    if (!playlist) return res.status(404).json({ error: 'Playlist no encontrada' });

    const fromUser = await User.findById(fromUserId).select('username friends');
    if (!fromUser) return res.status(404).json({ error: 'Usuario no encontrado' });
    if (String(playlist.userId) !== String(fromUserId)) {
      return res.status(403).json({ error: 'Solo el propietario puede compartir esta playlist' });
    }
    if (!fromUser.friends.map(String).includes(String(friendId))) {
      return res.status(403).json({ error: 'Solo puedes compartir playlists con tus amigos' });
    }

    const invitation = await new Message({
      sender: fromUserId,
      receiver: friendId,
      content: `${fromUser.username} te invitó a compartir la playlist "${playlist.name}"!`,
      type: 'playlist_invitation',
      playlistId: playlist.id,
      invitationStatus: 'pending'
    }).save();
    await User.findByIdAndUpdate(fromUserId, { $inc: { 'stats.messagesSent': 1 } });
    emitUserStatsChanged(fromUserId);
    if (realtimeIo) {
      realtimeIo.to(`user:${friendId}`).emit('messageReceived', {
        message: invitation.toObject()
      });
      realtimeIo.to(`user:${fromUserId}`).emit('messageSent', {
        message: invitation.toObject()
      });
    }

    res.json({ success: true, invitation });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function respondToPlaylistInvitation(messageId, userId, accept, trackIds = []) {
  if (!isValidObjectId(userId) || !isValidObjectId(messageId)) return { error: 'Datos de invitación no válidos' };
  const invitation = await Message.findOne({
    _id: messageId,
    receiver: userId,
    type: 'playlist_invitation',
    invitationStatus: 'pending'
  });
  if (!invitation) return { error: 'Invitación no encontrada o ya respondida' };
  const playlist = await Playlist.findOne({ id: invitation.playlistId });
  if (!playlist) return { error: 'Playlist no encontrada' };
  invitation.invitationStatus = accept ? 'accepted' : 'declined';
  await invitation.save();
  if (!accept) {
    realtimeIo?.to(`user:${invitation.sender}`).emit('messageUpdated', { messageId: invitation._id });
    realtimeIo?.to(`user:${userId}`).emit('messageUpdated', { messageId: invitation._id });
    return { invitation };
  }
  if (!playlist.sharedWith.some(id => String(id) === String(userId))) {
    playlist.sharedWith.push(userId);
    playlist.updatedAt = new Date();
    await playlist.save();
  }
  if (Array.isArray(trackIds) && trackIds.length) {
    const validTracks = await Song.find({ _id: { $in: trackIds } }).select('_id').lean();
    const existing = new Set(playlist.tracks.map(track => String(track)));
    validTracks.forEach(track => {
      if (!existing.has(String(track._id))) playlist.tracks.push(track._id);
    });
    const songs = playlist.tracks.length
      ? await Song.find({ _id: { $in: playlist.tracks } }).select('duration')
      : [];
    playlist.duration = songs.reduce((total, song) => total + Math.max(0, Number(song.duration) || 0), 0);
    playlist.updatedAt = new Date();
    await playlist.save();
  }
  if (realtimeIo) {
    realtimeIo.to(`user:${playlist.userId}`).emit('playlistChanged', { playlistId: playlist.id, memberId: userId });
    realtimeIo.to(`user:${userId}`).emit('playlistChanged', { playlistId: playlist.id, memberId: userId });
    realtimeIo.to(`user:${invitation.sender}`).emit('messageUpdated', { messageId: invitation._id });
    realtimeIo.to(`user:${userId}`).emit('messageUpdated', { messageId: invitation._id });
  }
  return { invitation, playlist };
}

app.post('/api/playlists/:id/members/remove', async (req, res) => {
  try {
    const userId = normalizeUserId(req.body.userId);
    const memberId = normalizeUserId(req.body.memberId);
    if (!isValidObjectId(userId) || !isValidObjectId(memberId)) {
      return res.status(400).json({ error: 'Usuarios no válidos' });
    }
    const playlist = await Playlist.findOne({ id: req.params.id });
    if (!playlist) return res.status(404).json({ error: 'Playlist no encontrada' });
    const isOwner = String(playlist.userId) === String(userId);
    const isLeaving = String(userId) === String(memberId);
    if (!isOwner && !isLeaving) return res.status(403).json({ error: 'No tienes permiso para modificar integrantes' });
    if (isOwner && String(memberId) === String(playlist.userId)) {
      return res.status(400).json({ error: 'El propietario no puede quitarse de la playlist' });
    }
    const updateResult = await Playlist.updateOne(
      { _id: playlist._id, sharedWith: memberId },
      { $pull: { sharedWith: memberId }, $set: { updatedAt: new Date() } }
    );
    if (!updateResult.matchedCount) {
      return res.status(404).json({ error: 'El usuario ya no pertenece a esta playlist' });
    }
    playlist.sharedWith = playlist.sharedWith.filter(id => String(id) !== String(memberId));
    if (realtimeIo) {
      realtimeIo.to(`user:${playlist.userId}`).emit('playlistChanged', { playlistId: playlist.id });
      realtimeIo.to(`user:${memberId}`).emit('playlistChanged', { playlistId: playlist.id });
    }
    res.json({ success: true, playlist });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/playlists/invitations/:messageId/respond', async (req, res) => {
  try {
    const result = await respondToPlaylistInvitation(req.params.messageId, req.body.userId, req.body.accept !== false, req.body.trackIds);
    if (result.error) return res.status(404).json(result);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/messages/:messageId/accept', async (req, res) => {
  try {
    const result = await respondToPlaylistInvitation(req.params.messageId, req.body.userId, true);
    if (result.error) return res.status(404).json(result);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/playlists/:id/accept', async (req, res) => {
  try {
    if (!isValidObjectId(req.body.userId)) return res.status(400).json({ error: 'Usuario no válido' });
    const invitation = await Message.findOne({
      receiver: req.body.userId,
      playlistId: req.params.id,
      type: 'playlist_invitation',
      invitationStatus: 'pending'
    });
    if (!invitation) return res.status(404).json({ error: 'Invitación no encontrada o ya respondida' });
    const result = await respondToPlaylistInvitation(invitation._id, req.body.userId, true, req.body.trackIds);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/messages/:messageId/decline', async (req, res) => {
  try {
    const result = await respondToPlaylistInvitation(req.params.messageId, req.body.userId, false);
    if (result.error) return res.status(404).json(result);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/playlists/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { userId } = req.body;
    if (!userId) return res.status(400).json({ error: 'Falta userId' });
    const playlist = await Playlist.findOne({ id }).select('userId sharedWith');
    if (!playlist) return res.status(404).json({ error: 'Playlist no encontrada' });
    if (String(playlist.userId) !== String(userId)) {
      return res.status(403).json({ error: 'Solo el propietario puede eliminar esta playlist' });
    }
    const savedByUsers = await User.find({ savedPlaylists: id }).select('_id').lean();
    await Playlist.deleteOne({ id });
    await User.updateMany(
      { savedPlaylists: id },
      { $pull: { savedPlaylists: id }, $inc: { 'stats.playlistsSaved': -1 } }
    );
    const recipients = new Set([
      String(playlist.userId),
      ...(playlist.sharedWith || []).map(String),
      ...savedByUsers.map(savedUser => String(savedUser._id))
    ]);
    for (const recipientId of recipients) {
      realtimeIo?.to(`user:${recipientId}`).emit('playlistChanged', { playlistId: id, deleted: true });
      if (savedByUsers.some(savedUser => String(savedUser._id) === recipientId)) {
        emitUserStatsChanged(recipientId);
      }
    }
    res.json({ success: true, message: 'Playlist eliminada correctamente' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post(['/api/yt-download', '/api/yt-download/upload'], (_req, res) => {
  res.status(410).json({
    error: 'La descarga local de MP3 solo está disponible en la aplicación de escritorio.'
  });
});

app.get('/api/media/:fileId', async (req, res) => {
  const { fileId } = req.params;
  if (!/^[\w-]{25,}$/.test(fileId)) {
    return res.status(400).json({ error: 'El archivo multimedia no es válido.' });
  }

  const isImage = req.get('sec-fetch-dest') === 'image'
    || /^image\//i.test(req.get('accept') || '');
  const mediaUrl = new URL(
    isImage ? 'https://drive.google.com/thumbnail' : 'https://drive.google.com/uc'
  );
  mediaUrl.searchParams.set('id', fileId);
  if (isImage) mediaUrl.searchParams.set('sz', 'w1000');
  else mediaUrl.searchParams.set('export', 'download');

  if (!isImage && process.env.NODE_ENV !== 'production') {
    const headers = {};
    if (req.headers.range) headers.Range = req.headers.range;
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const response = await fetch(mediaUrl, { headers, signal: controller.signal });
      const contentType = response.headers.get('content-type') || 'application/octet-stream';
      if (!response.ok || contentType.includes('text/html')) {
        await response.body?.cancel();
        console.error('Google Drive no devolvió un archivo de audio reproducible.', {
          fileId,
          status: response.status,
          contentType
        });
        return res.status(response.ok ? 502 : response.status).json({
          error: 'No se pudo obtener el archivo de audio desde Google Drive.'
        });
      }

      res.setHeader('Content-Type', contentType);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      for (const header of ['content-length', 'content-range']) {
        const value = response.headers.get(header);
        if (value) res.setHeader(header, value);
      }
      res.status(response.status);
      const mediaStream = Readable.fromWeb(response.body);
      mediaStream.on('error', error => {
        if (error.name === 'AbortError') return;
        console.error('Se interrumpió la transmisión local de audio desde Google Drive.', {
          fileId,
          message: error.message
        });
        if (!res.headersSent) res.status(502).end();
        else res.destroy();
      });
      mediaStream.pipe(res);
      return;
    } catch (error) {
      if (error.name === 'AbortError') return;
      console.error('No se pudo transmitir audio localmente desde Google Drive.', {
        fileId,
        message: error.message
      });
      return res.status(502).json({ error: 'No se pudo obtener el archivo de audio desde Google Drive.' });
    }
  }

  res.vary('Accept');
  res.vary('Sec-Fetch-Dest');
  res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
  return res.redirect(302, mediaUrl.href);
});

if (process.env.NODE_ENV === 'production') {
  const webAppDirectory = path.resolve(process.cwd(), 'dist');
  app.use(express.static(webAppDirectory));
  app.use((req, res, next) => {
    if (
      req.method !== 'GET'
      || req.path === '/api'
      || req.path.startsWith('/api/')
      || req.path === '/socket.io'
      || req.path.startsWith('/socket.io/')
    ) {
      next();
      return;
    }
    res.sendFile(path.join(webAppDirectory, 'index.html'), error => {
      if (error) next(error);
    });
  });
}

const isMainModule = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  const requestedPort = process.env.PORT === '0' ? 0 : Number(process.env.PORT) || 5000;
  const host = desktopDownloaderOnly ? '127.0.0.1' : undefined;
  const server = createServer(app);
  server.on('error', error => {
    console.error('No se pudo iniciar el servidor HTTP.', {
      port: requestedPort,
      host: host || '0.0.0.0',
      code: error.code,
      message: error.message
    });
    process.exitCode = 1;
  });
  const onListening = () => {
    const address = server.address();
    if (!address || typeof address === 'string') {
      console.error('El servidor informó que inició, pero no tiene una dirección TCP disponible.');
      return;
    }
    const boundPort = address.port;
    console.log(desktopDownloaderOnly
      ? `amgc_DESKTOP_DOWNLOADER_READY:${boundPort}`
      : `Servidor corriendo en puerto ${boundPort}`);
  };
  if (host) server.listen(requestedPort, host, onListening);
  else server.listen(requestedPort, onListening);

  if (!desktopDownloaderOnly) {
    const io = new SocketIOServer(server, {
      cors: { origin: true, credentials: true }
    });
    realtimeIo = io;

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (typeof token !== 'string' || !token) {
        return next(new Error('Se requiere una sesión autenticada.'));
      }
      const payload = jwt.verify(token, jwtSecret);
      const userId = normalizeUserId(payload.sub);
      if (!userId || !isValidObjectId(userId)) {
        return next(new Error('La sesión no es válida.'));
      }
      const user = await User.findById(userId).select('_id isAdmin permissions');
      if (!user) return next(new Error('La cuenta asociada ya no existe.'));
      socket.data.userId = String(user._id);
      socket.data.canManageUsers = Boolean(user.isAdmin || user.permissions?.includes('manage_users'));
      socket.data.tokenExpiresAt = Number.isFinite(Number(payload.exp))
        ? Number(payload.exp) * 1000
        : null;
      return next();
    } catch {
      return next(new Error('La sesión no es válida o ha expirado.'));
    }
  });

  io.on('connection', (socket) => {
    const authenticatedUserId = socket.data.userId;
    const tokenExpiresAt = Number(socket.data.tokenExpiresAt);
    const tokenExpiryDelay = Number.isFinite(tokenExpiresAt)
      ? Math.max(0, tokenExpiresAt - Date.now())
      : null;
    const tokenExpiryTimer = tokenExpiryDelay === null
      ? null
      : setTimeout(() => socket.disconnect(true), tokenExpiryDelay);
    socket.join(`user:${authenticatedUserId}`);
    if (socket.data.canManageUsers) socket.join('admins');
    const restoredQueueSessionId = listenTogetherQueueSessionByUser.get(authenticatedUserId);
    const restoredQueueSession = restoredQueueSessionId
      ? listenTogetherQueueSessions.get(restoredQueueSessionId)
      : null;
    if (restoredQueueSession) {
      const role = restoredQueueSession.hostId === authenticatedUserId
        ? 'host'
        : restoredQueueSession.followerId === authenticatedUserId
          ? 'follower'
          : null;
      if (role) {
        socket.join(restoredQueueSession.room);
        if (role === 'host') restoredQueueSession.hostSocketId = socket.id;
        else restoredQueueSession.followerSocketId = socket.id;
        if (restoredQueueSession.disconnectTimer) {
          clearTimeout(restoredQueueSession.disconnectTimer);
          restoredQueueSession.disconnectTimer = null;
        }
        socket.emit('listenTogetherQueueSessionRestore', {
          sessionId: restoredQueueSession.sessionId,
          role,
          peerId: role === 'host'
            ? restoredQueueSession.followerId
            : restoredQueueSession.hostId,
          jamActive: restoredQueueSession.jamActive,
          songIds: [...restoredQueueSession.songIds],
          upcomingSongIds: [...restoredQueueSession.upcomingSongIds],
          revision: restoredQueueSession.queueRevision,
          queueName: restoredQueueSession.queueName
        });
      }
    }
    const refreshFriendIds = async () => {
      const user = await User.findById(authenticatedUserId).select('friends').lean();
      socket.data.friendIds = (user?.friends || []).map(String);
      return socket.data.friendIds;
    };
    const getPlaybackOwnerSocket = playback => {
      const isOwnerSocket = activeSocket => (
        activeSocket?.data.userId === authenticatedUserId
        && activeSocket.data.playbackDeviceId === playback?.deviceId
      );
      // Prefer an exact live match. A playbackSocketByUser entry can become stale
      // after reconnects and must never redirect control to another device.
      const ownerSocket = [...io.sockets.sockets.values()].find(isOwnerSocket);
      if (ownerSocket?.connected) {
        playbackSocketByUser.set(authenticatedUserId, ownerSocket.id);
        return ownerSocket;
      }
      const mappedSocket = io.sockets.sockets.get(playbackSocketByUser.get(authenticatedUserId));
      if (isOwnerSocket(mappedSocket)) return mappedSocket;
      return null;
    };
    const getConnectedPlaybackDevices = async () => {
      const devices = new Map();
      const history = await PlaybackDevice.find({ userId: authenticatedUserId })
        .sort({ lastSeenAt: -1 })
        .lean();
      for (const device of history) {
        if (typeof device.deviceId !== 'string' || !device.deviceId) continue;
        devices.set(device.deviceId, {
          deviceId: device.deviceId,
          deviceName: normalizePlaybackDeviceName(device.deviceName),
          deviceType: ['mobile', 'desktop'].includes(device.deviceType) ? device.deviceType : 'unknown',
          firstSeenAt: device.firstSeenAt || null,
          lastSeenAt: device.lastSeenAt || null,
          isConnected: false
        });
      }
      for (const activeSocket of io.sockets.sockets.values()) {
        const { playbackDeviceId, playbackDeviceName, playbackDeviceType } = activeSocket.data;
        if (
          activeSocket.data.userId !== authenticatedUserId
          || typeof playbackDeviceId !== 'string'
          || !playbackDeviceId
        ) continue;
        const existingDevice = devices.get(playbackDeviceId);
        devices.set(playbackDeviceId, {
          ...existingDevice,
          deviceId: playbackDeviceId,
          deviceName: normalizePlaybackDeviceName(playbackDeviceName || existingDevice?.deviceName
            || inferPlaybackDeviceName(activeSocket.handshake.headers['user-agent'], playbackDeviceType)),
          deviceType: ['mobile', 'desktop'].includes(playbackDeviceType)
            ? playbackDeviceType
            : existingDevice?.deviceType || 'unknown',
          isConnected: true
        });
      }
      return normalizePlaybackDeviceList([...devices.values()]);
    };
    const emitPlaybackDevicesChanged = async () => {
      try {
        const devices = await getConnectedPlaybackDevices();
        io.to(`user:${authenticatedUserId}`).emit('playbackDevicesChanged', {
          userId: authenticatedUserId,
          devices
        });
      } catch (error) {
        console.error('No se pudo consultar el historial de dispositivos de reproducción.', error);
      }
    };
    const registerPlaybackDevice = async () => {
      const now = new Date();
      const filter = {
        userId: authenticatedUserId,
        deviceId: socket.data.playbackDeviceId
      };
      const update = {
        $set: {
          deviceName: socket.data.playbackDeviceName,
          deviceType: socket.data.playbackDeviceType,
          lastSeenAt: now
        },
        $setOnInsert: { firstSeenAt: now }
      };
      try {
        await PlaybackDevice.findOneAndUpdate(filter, update, { upsert: true, returnDocument: 'after' });
      } catch (error) {
        if (error.code !== 11000) throw error;
        await PlaybackDevice.findOneAndUpdate(filter, update, { returnDocument: 'after' });
      }
      return PlaybackDevice.find({ userId: authenticatedUserId })
        .sort({ lastSeenAt: -1 })
        .lean();
    };
    socket.on('playbackDeviceRemoveRequest', async ({ deviceId, deviceIds } = {}, acknowledge = () => {}) => {
      const requestedDeviceIds = Array.isArray(deviceIds) ? deviceIds : [deviceId];
      if (
        !requestedDeviceIds.length
        || requestedDeviceIds.length > 1000
        || requestedDeviceIds.some(id => typeof id !== 'string')
      ) {
        acknowledge({ success: false, error: 'El dispositivo indicado no es válido.' });
        return;
      }
      const normalizedDeviceIds = [...new Set(requestedDeviceIds
        .map(id => id.trim())
        .filter(Boolean))];
      if (
        !normalizedDeviceIds.length
        || normalizedDeviceIds.some(id => id.length > 128)
      ) {
        acknowledge({ success: false, error: 'El dispositivo indicado no es válido.' });
        return;
      }
      const isConnected = [...io.sockets.sockets.values()].some(activeSocket => (
        activeSocket.data.userId === authenticatedUserId
        && normalizedDeviceIds.includes(activeSocket.data.playbackDeviceId)
      ));
      if (isConnected) {
        acknowledge({ success: false, error: 'Desconecta los dispositivos antes de eliminarlos.' });
        return;
      }
      try {
        const result = await PlaybackDevice.deleteMany({
          userId: authenticatedUserId,
          deviceId: { $in: normalizedDeviceIds }
        });
        if (!result.deletedCount) {
          acknowledge({ success: false, error: 'El dispositivo ya no está registrado.' });
          return;
        }
        await emitPlaybackDevicesChanged();
        acknowledge({ success: true, deletedCount: result.deletedCount });
      } catch (error) {
        console.error('No se pudo eliminar el dispositivo de reproducción.', error);
        acknowledge({ success: false, error: 'No se pudo eliminar el dispositivo.' });
      }
    });
    const publishPlaybackState = (playback, friendIds = socket.data.friendIds || []) => {
      playbackStateByUser.set(authenticatedUserId, playback);
      io.to(`user:${authenticatedUserId}`).emit('playbackOwnerChanged', {
        userId: authenticatedUserId,
        playback
      });
      for (const friendId of friendIds) {
        io.to(`user:${friendId}`).emit('playbackStatusChanged', {
          userId: authenticatedUserId,
          playback
        });
      }
    };
    const repairTransferAfterTargetDisconnect = async transferTarget => {
      const currentPlayback = playbackStateByUser.get(authenticatedUserId);
      if (
        transferTarget?.socketId !== socket.id
        || !currentPlayback
        || currentPlayback.transferPending !== true
        || currentPlayback.transferId !== transferTarget.transferId
        || currentPlayback.transferTargetDeviceId !== transferTarget.deviceId
      ) return false;
      const failedAt = Date.now();
      const failedPlayback = {
        ...currentPlayback,
        playbackRevision: getNextPlaybackRevision(authenticatedUserId, currentPlayback),
        isPlaying: currentPlayback.resumeSourceOnTransferFailure === true,
        resumeAfterTransfer: false,
        resumeSourceOnTransferFailure: false,
        transferTargetDeviceId: '',
        transferPending: false,
        sourceUpdatedAt: failedAt,
        updatedAt: new Date(failedAt).toISOString()
      };
      const savedPlayback = await User.findOneAndUpdate(
        {
          _id: authenticatedUserId,
          'lastPlayed.transferId': transferTarget.transferId,
          'lastPlayed.transferPending': true,
          'lastPlayed.transferTargetDeviceId': transferTarget.deviceId
        },
        { $set: { lastPlayed: failedPlayback } },
        { returnDocument: 'after' }
      ).select('_id').lean();
      if (!savedPlayback) return false;
      const latestPlayback = playbackStateByUser.get(authenticatedUserId);
      if (
        latestPlayback?.transferId !== transferTarget.transferId
        || latestPlayback.transferPending !== true
      ) return false;
      publishPlaybackState(failedPlayback);
      if (playbackTransferTargetByUser.get(authenticatedUserId)?.transferId === transferTarget.transferId) {
        playbackTransferTargetByUser.delete(authenticatedUserId);
      }
      clearPlaybackTransferLock(authenticatedUserId, transferTarget.transferId);
      return true;
    };
    const onlinePresencePromise = User.findByIdAndUpdate(
      authenticatedUserId,
      { isOnline: true, lastActive: new Date() },
      { returnDocument: 'after' }
    ).select('lastActive').lean();
    Promise.all([refreshFriendIds(), onlinePresencePromise]).then(([friendIds, onlineUser]) => {
      for (const friendId of friendIds) {
        io.to(`user:${friendId}`).emit('presenceChanged', {
          userId: authenticatedUserId,
          isOnline: true,
          updatedAt: onlineUser?.lastActive
        });
      }
    }).catch(error => console.error('Error actualizando presencia y amigos del socket:', error));

    socket.on('playbackStateRequest', async (payload = {}, acknowledge = () => {}) => {
      const acknowledgeResult = typeof acknowledge === 'function' ? acknowledge : () => {};
      try {
        const deviceId = payload && typeof payload === 'object' && !Array.isArray(payload)
          ? payload.deviceId
          : null;
        let playbackDevices = [];
        if (typeof deviceId === 'string' && deviceId.trim() && deviceId.length <= 128) {
          socket.data.playbackDeviceId = deviceId.trim();
          socket.data.playbackDeviceType = inferPlaybackDeviceType(
            payload?.deviceType,
            socket.handshake.headers['user-agent']
          );
          socket.data.playbackDeviceName = normalizePlaybackDeviceName(payload?.deviceName)
            || getLocalMachinePlaybackDeviceName(socket)
            || inferPlaybackDeviceName(
              socket.handshake.headers['user-agent'],
              socket.data.playbackDeviceType
            );
          playbackDevices = await registerPlaybackDevice();
          await emitPlaybackDevicesChanged();
        }
        let playback = playbackStateByUser.get(authenticatedUserId);
        let persistedPlayback = null;
        try {
          persistedPlayback = (await User.findById(authenticatedUserId).select('lastPlayed').lean())?.lastPlayed;
        } catch (error) {
          console.error('No se pudo recuperar el respaldo de reproducción del usuario.', error);
        }
        if (shouldPreferPersistedPlayback(playback, persistedPlayback)) {
          playback = persistedPlayback;
          playbackStateByUser.set(authenticatedUserId, playback);
        }
        if (playback?.songId) {
          const knownDevice = playbackDevices.find(device => device.deviceId === playback.deviceId);
          if (
            !['mobile', 'desktop'].includes(playback.deviceType)
            || !playback.deviceName
          ) {
            playback = {
              ...playback,
              deviceType: ['mobile', 'desktop'].includes(playback.deviceType)
                ? playback.deviceType
                : knownDevice?.deviceType || 'unknown',
              deviceName: normalizePlaybackDeviceName(playback.deviceName || knownDevice?.deviceName)
            };
            playbackStateByUser.set(authenticatedUserId, playback);
          }
          if (playback.deviceId && socket.data.playbackDeviceId === playback.deviceId) {
            playbackSocketByUser.set(authenticatedUserId, socket.id);
          }
          socket.emit('playbackOwnerChanged', {
            userId: authenticatedUserId,
            playback
          });
          if (
            playback.transferPending === true
            && playback.transferTargetDeviceId === socket.data.playbackDeviceId
          ) {
            playbackTransferTargetByUser.set(authenticatedUserId, {
              deviceId: playback.transferTargetDeviceId,
              transferId: playback.transferId,
              socketId: socket.id
            });
            socket.emit('playbackTransferCommand', {
              playback,
              transferId: playback.transferId,
              transferRequestId: playback.transferRequestId || '',
              resumeAfterTransfer: playback.resumeAfterTransfer === true,
              requestedSongId: playback.requestedSongId || ''
            });
          }
        }
        acknowledgeResult({
          success: true,
          userId: authenticatedUserId,
          devices: await getConnectedPlaybackDevices(),
          playback: playback?.songId ? playback : null
        });
      } catch (error) {
        console.error('No se pudo consultar la reproducción activa del usuario:', error);
        acknowledgeResult({
          success: false,
          error: 'No se pudo sincronizar el estado de reproducción y los dispositivos.'
        });
      }
    });

    socket.on('playbackControlRequest', (payload = {}, acknowledge = () => {}) => {
      const acknowledgeResult = typeof acknowledge === 'function' ? acknowledge : () => {};
      const { action, deviceId, position, songId } = payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload
        : {};
      const allowedActions = new Set(['toggle', 'play', 'pause', 'next', 'previous', 'seek', 'shuffle', 'repeat-one', 'playTrack']);
      if (
        !allowedActions.has(action)
        || typeof deviceId !== 'string'
        || !deviceId.trim()
        || deviceId.length > 128
      ) {
        acknowledgeResult({ success: false, error: 'La acción de reproducción no es válida.' });
        return;
      }

      const playback = playbackStateByUser.get(authenticatedUserId);
      if (!playback?.songId || !playback.deviceId) {
        acknowledgeResult({
          success: false,
          error: 'No hay una sesión de reproducción disponible.',
          playbackUnavailable: true
        });
        return;
      }
      const ownerSocket = getPlaybackOwnerSocket(playback);
      if (
        !ownerSocket
        || !ownerSocket.connected
      ) {
        acknowledgeResult({
          success: false,
          error: 'El dispositivo que reproduce no está conectado.',
          ownerDisconnected: true
        });
        return;
      }
      if (action === 'seek' && (!Number.isFinite(Number(position)) || Number(position) < 0)) {
        acknowledgeResult({ success: false, error: 'La posición de reproducción no es válida.' });
        return;
      }
      if (action === 'playTrack' && (typeof songId !== 'string' || !songId.trim() || songId.length > 128)) {
        acknowledgeResult({ success: false, error: 'La canción solicitada no es válida.' });
        return;
      }

      const command = { action };
      if (action === 'seek') command.position = Number(position);
      if (action === 'playTrack') command.songId = songId.trim();
      ownerSocket.timeout(action === 'playTrack' ? PLAYBACK_CONTROL_TRACK_TIMEOUT_MS + 5000 : 5000)
        .emit('playbackControlCommand', command, (timeoutError, result) => {
          if (timeoutError) {
            acknowledgeResult({
              success: false,
              error: 'El dispositivo no respondió al control remoto.',
              ownerUnresponsive: true
            });
            return;
          }
          acknowledgeResult(result?.success
            ? { success: true }
            : { success: false, error: result?.error || 'No se pudo controlar la reproducción.' });
        });
    });

    socket.on('accountQueueRequest', async (acknowledge = () => {}) => {
      try {
        const queue = await getAccountQueueSnapshot(authenticatedUserId);
        const hasSavedQueue = queue.revision > 0 || queue.songIds.length > 0 || queue.sourceSongIds.length > 0;
        if (hasSavedQueue) socket.emit('accountQueueSnapshot', queue);
        const playback = playbackStateByUser.get(authenticatedUserId);
        const ownerSocket = playback?.deviceId ? getPlaybackOwnerSocket(playback) : null;
        if (ownerSocket) ownerSocket.emit('accountQueuePublishRequest');
        acknowledge(hasSavedQueue || ownerSocket
          ? { success: true }
          : { success: false, error: 'No hay una reproducción activa en esta cuenta.' });
      } catch (error) {
        console.error('No se pudo recuperar la cola de la cuenta.', error);
        acknowledge({ success: false, error: 'No se pudo cargar la cola de la cuenta.' });
      }
    });

    socket.on('accountQueueSnapshot', (payload = {}, acknowledge = () => {}) => {
      const mutation = runAccountQueueMutation(authenticatedUserId, async () => {
      const { revision, songIds, sourceSongIds, queueName, baseFingerprint } = payload;
      const playback = playbackStateByUser.get(authenticatedUserId);
      if (
        playback?.transferPending === true
        || !playback?.deviceId
        || playback.deviceId !== socket.data.playbackDeviceId
        || playbackSocketByUser.get(authenticatedUserId) !== socket.id
      ) {
        acknowledge({ success: false, error: 'Solo el dispositivo que reproduce puede sincronizar la cola.' });
        return;
      }
      if (
        !Array.isArray(songIds)
        || songIds.length > 5000
        || songIds.some(id => !isValidObjectId(String(id)))
        || (sourceSongIds !== undefined && (
          !Array.isArray(sourceSongIds)
          || sourceSongIds.length > 5000
          || sourceSongIds.some(id => !isValidObjectId(String(id)))
        ))
      ) {
        acknowledge({ success: false, error: 'La cola compartida contiene canciones no válidas.' });
        return;
      }
      if (
        baseFingerprint !== undefined
        && baseFingerprint !== ''
        && (typeof baseFingerprint !== 'string' || !/^[a-f\d]{16}$/i.test(baseFingerprint))
      ) {
        acknowledge({ success: false, error: 'La revisión base de la cola no es válida.' });
        return;
      }
      try {
        const previousQueue = await getAccountQueueSnapshot(authenticatedUserId);
        const baseFingerprintMatches = !baseFingerprint
          || baseFingerprint === getAccountQueueSnapshotFingerprint(previousQueue);
        if (
          !Number.isInteger(revision)
          || revision !== previousQueue.revision
          || !baseFingerprintMatches
        ) {
          socket.emit('accountQueueSnapshot', previousQueue);
          acknowledge({ success: true, stale: true, revision: previousQueue.revision });
          return;
        }
        const normalizedSongIds = songIds.map(id => String(id).toLowerCase());
        const normalizedSourceSongIds = Array.isArray(sourceSongIds)
          ? sourceSongIds.map(id => String(id).toLowerCase())
          : previousQueue.sourceSongIds;
        const normalizedQueueName = typeof queueName === 'string' && queueName.trim()
          ? queueName.trim().slice(0, 100)
          : previousQueue.queueName || 'GENERAL';
        const allSongIds = [...new Set([...normalizedSongIds, ...normalizedSourceSongIds])];
        const existingSongIds = new Set((await Song.find({ _id: { $in: allSongIds } })
          .select('_id')
          .lean()).map(song => String(song._id)));
        if (allSongIds.some(id => !existingSongIds.has(id))) {
          acknowledge({ success: false, error: 'La cola contiene canciones que ya no están disponibles.' });
          return;
        }
        const queue = {
          revision: previousQueue.revision + 1,
          songIds: normalizedSongIds,
          sourceSongIds: normalizedSourceSongIds,
          queueName: normalizedQueueName
        };
        const revisionFilter = previousQueue.revision === 0
          ? {
            $or: [
              { accountQueueRevision: 0 },
              { accountQueueRevision: { $exists: false } }
            ]
          }
          : { accountQueueRevision: previousQueue.revision };
        const saved = await User.updateOne(
          { _id: authenticatedUserId, ...revisionFilter },
          {
            $set: {
              accountQueue: normalizedSongIds,
              accountQueueSourceSongIds: normalizedSourceSongIds,
              accountQueueName: normalizedQueueName,
              accountQueueRevision: queue.revision
            }
          }
        );
        if (!saved.matchedCount) {
          const persistedQueue = await User.findById(authenticatedUserId)
            .select('accountQueue accountQueueSourceSongIds accountQueueName accountQueueRevision')
            .lean();
          if (persistedQueue) {
            const latestQueue = {
              revision: Math.max(0, Number(persistedQueue.accountQueueRevision) || 0),
              songIds: Array.isArray(persistedQueue.accountQueue)
                ? persistedQueue.accountQueue.map(String)
                : [],
              sourceSongIds: Array.isArray(persistedQueue.accountQueueSourceSongIds)
                ? persistedQueue.accountQueueSourceSongIds.map(String)
                : [],
              queueName: typeof persistedQueue.accountQueueName === 'string' && persistedQueue.accountQueueName.trim()
                ? persistedQueue.accountQueueName.trim()
                : 'GENERAL'
            };
            accountQueueByUser.set(authenticatedUserId, latestQueue);
            socket.emit('accountQueueSnapshot', latestQueue);
            acknowledge({ success: true, stale: true, revision: latestQueue.revision });
            return;
          }
          acknowledge({ success: false, error: 'La cola cambió. Vuelve a sincronizarla.' });
          return;
        }
        accountQueueByUser.set(authenticatedUserId, queue);
        io.to(`user:${authenticatedUserId}`).emit('accountQueueSnapshot', queue);
        syncListenTogetherJamQueue(authenticatedUserId, queue);
        acknowledge({ success: true, revision: queue.revision });
      } catch (error) {
        console.error('No se pudo validar la cola de la cuenta.', error);
        acknowledge({ success: false, error: 'No se pudo sincronizar la cola de la cuenta.' });
      }
      });
      void mutation.then(result => {
        if (result?.success === false) acknowledge(result);
      });
    });

    socket.on('accountQueueAdvance', async ({ revision, count = 0, sourceCount = 0 } = {}, acknowledge = () => {}) => {
      const result = await runAccountQueueMutation(authenticatedUserId, async () => {
        const playback = playbackStateByUser.get(authenticatedUserId);
        if (
          playback?.transferPending === true
          || !playback?.deviceId
          || playback.deviceId !== socket.data.playbackDeviceId
          || playbackSocketByUser.get(authenticatedUserId) !== socket.id
        ) {
          return { success: false, error: 'Solo el dispositivo que reproduce puede avanzar la cola.' };
        }
        const queue = await getAccountQueueSnapshot(authenticatedUserId);
        if (queue.revision !== revision) {
          socket.emit('accountQueueSnapshot', queue);
          return { success: true, stale: true, revision: queue.revision };
        }
        if (
          !Number.isInteger(count)
          || count < 0
          || count > queue.songIds.length
          || !Number.isInteger(sourceCount)
          || sourceCount < 0
          || sourceCount > queue.sourceSongIds.length
          || count + sourceCount < 1
        ) {
          return { success: false, error: 'No se pudo avanzar la cola de la cuenta.' };
        }
        const nextQueue = {
          ...queue,
          revision: queue.revision + 1,
          songIds: queue.songIds.slice(count),
          sourceSongIds: queue.sourceSongIds.slice(sourceCount)
        };
        const revisionFilter = queue.revision === 0
          ? {
            $or: [
              { accountQueueRevision: 0 },
              { accountQueueRevision: { $exists: false } }
            ]
          }
          : { accountQueueRevision: queue.revision };
        try {
          const saved = await User.updateOne(
            { _id: authenticatedUserId, ...revisionFilter },
            {
              $set: {
                accountQueue: nextQueue.songIds,
                accountQueueSourceSongIds: nextQueue.sourceSongIds,
                accountQueueRevision: nextQueue.revision
              }
            }
          );
          if (!saved.matchedCount) {
            const persistedQueue = await User.findById(authenticatedUserId)
              .select('accountQueue accountQueueSourceSongIds accountQueueName accountQueueRevision')
              .lean();
            if (persistedQueue) {
              const latestQueue = {
                revision: Math.max(0, Number(persistedQueue.accountQueueRevision) || 0),
                songIds: Array.isArray(persistedQueue.accountQueue)
                  ? persistedQueue.accountQueue.map(String)
                  : [],
                sourceSongIds: Array.isArray(persistedQueue.accountQueueSourceSongIds)
                  ? persistedQueue.accountQueueSourceSongIds.map(String)
                  : [],
                queueName: typeof persistedQueue.accountQueueName === 'string' && persistedQueue.accountQueueName.trim()
                  ? persistedQueue.accountQueueName.trim()
                  : 'GENERAL'
              };
              accountQueueByUser.set(authenticatedUserId, latestQueue);
              socket.emit('accountQueueSnapshot', latestQueue);
              return { success: true, stale: true, revision: latestQueue.revision };
            }
            return { success: false, error: 'No se pudo sincronizar la cola de la cuenta.' };
          }
          accountQueueByUser.set(authenticatedUserId, nextQueue);
          syncListenTogetherJamQueue(authenticatedUserId, nextQueue);
          socket.to(`user:${authenticatedUserId}`).emit('accountQueueAdvanced', {
            revision: nextQueue.revision,
            count,
            sourceCount
          });
          return { success: true, revision: nextQueue.revision };
        } catch (error) {
          console.error('No se pudo avanzar la cola de la cuenta.', error);
          return { success: false, error: 'No se pudo sincronizar la cola de la cuenta.' };
        }
      });
      acknowledge(result);
    });

    socket.on('accountQueueAddRequest', async (payload = {}, acknowledge = () => {}) => {
      const requestedSongIds = Array.isArray(payload?.songIds)
        ? payload.songIds
        : [payload?.songId];
      const requestId = typeof payload?.requestId === 'string' ? payload.requestId.trim() : '';
      const normalizedSongIds = requestedSongIds.map(songId => String(songId || '').toLowerCase());
      if (
        requestId.length > 128
        || !normalizedSongIds.length
        || normalizedSongIds.length > 5000
        || normalizedSongIds.some(songId => !isValidObjectId(songId))
      ) {
        acknowledge({ success: false, error: 'Las canciones solicitadas para añadir no son válidas.' });
        return;
      }
      const requestKey = requestId ? `${authenticatedUserId}:${requestId}` : '';
      const previousRequest = requestKey
        ? accountQueueAddRequestPromisesById.get(requestKey)
        : null;
      if (previousRequest) {
        if (
          !Array.isArray(previousRequest.songIds)
          || previousRequest.songIds.length !== normalizedSongIds.length
          || previousRequest.songIds.some((songId, index) => songId !== normalizedSongIds[index])
        ) {
          acknowledge({ success: false, error: 'El identificador de solicitud ya fue utilizado.' });
          return;
        }
        const previousResult = previousRequest.promise
          ? await previousRequest.promise
          : previousRequest.result;
        if (previousResult?.success) {
          try {
            const snapshot = await getFreshAccountQueueSnapshot();
            acknowledge({ ...previousResult, snapshot });
          } catch (error) {
            console.error('No se pudo confirmar una adición previa a la cola de la cuenta.', error);
            acknowledge({
              success: false,
              error: 'No se pudo confirmar la adición a la cola.'
            });
          }
        } else {
          acknowledge(previousResult);
        }
        return;
      }
      const mutationPromise = runAccountQueueMutation(authenticatedUserId, async () => {
        const playback = playbackStateByUser.get(authenticatedUserId);
        if (playback?.transferPending === true) {
          return { success: false, ownerUnresponsive: true, error: 'La reproducción se está transfiriendo a otro dispositivo.' };
        }
        try {
          const uniqueSongIds = [...new Set(normalizedSongIds)];
          const availableSongIds = new Set((await Song.find({ _id: { $in: uniqueSongIds } })
            .select('_id')
            .lean()).map(song => String(song._id).toLowerCase()));
          if (uniqueSongIds.some(songId => !availableSongIds.has(songId))) {
            return { success: false, error: 'Una o más canciones ya no están disponibles.' };
          }
          const ownerSocket = getPlaybackOwnerSocket(playback);
          if (ownerSocket && ownerSocket.id !== socket.id) {
            const ownerResult = await new Promise(resolve => {
              ownerSocket.timeout(15000).emit('accountQueueAddCommand', {
                songIds: normalizedSongIds
              }, (deliveryError, response) => {
                resolve(deliveryError
                  ? { success: false, ownerUnresponsive: true, error: 'El dispositivo que reproduce no respondió.' }
                  : response || { success: false, error: 'No se pudo aplicar el cambio de cola.' });
              });
            });
            if (!ownerResult.success) return ownerResult;
            const snapshot = await getFreshAccountQueueSnapshot();
            return { success: true, revision: snapshot.revision, snapshot };
          }
          for (let attempt = 0; attempt < 3; attempt += 1) {
            const previousQueue = await getFreshAccountQueueSnapshot();
            const nextQueue = appendAccountQueueSongs(previousQueue, normalizedSongIds);
            if (!nextQueue) {
              return { success: false, error: 'La cola alcanzó el máximo de 5000 canciones.' };
            }
            const revisionFilter = previousQueue.revision === 0
              ? {
                $or: [
                  { accountQueueRevision: 0 },
                  { accountQueueRevision: { $exists: false } }
                ]
              }
              : { accountQueueRevision: previousQueue.revision };
            const persistedQueue = await User.findOneAndUpdate(
              { _id: authenticatedUserId, ...revisionFilter },
              {
                $set: { accountQueue: nextQueue.songIds },
                $inc: { accountQueueRevision: 1 }
              },
              { new: true }
            )
              .select('accountQueue accountQueueSourceSongIds accountQueueName accountQueueRevision')
              .lean();
            if (!persistedQueue) continue;
            const queue = {
              revision: Math.max(0, Number(persistedQueue.accountQueueRevision) || 0),
              songIds: Array.isArray(persistedQueue.accountQueue)
                ? persistedQueue.accountQueue.map(String)
                : [],
              sourceSongIds: Array.isArray(persistedQueue.accountQueueSourceSongIds)
                ? persistedQueue.accountQueueSourceSongIds.map(String)
                : [],
              queueName: typeof persistedQueue.accountQueueName === 'string' && persistedQueue.accountQueueName.trim()
                ? persistedQueue.accountQueueName.trim()
                : 'GENERAL'
            };
            accountQueueByUser.set(authenticatedUserId, queue);
            io.to(`user:${authenticatedUserId}`).emit('accountQueueSnapshot', queue);
            syncListenTogetherJamQueue(authenticatedUserId, queue);
            return { success: true, revision: queue.revision, snapshot: queue };
          }
          const latestQueue = await getFreshAccountQueueSnapshot();
          socket.emit('accountQueueSnapshot', latestQueue);
          return {
            success: false,
            stale: true,
            revision: latestQueue.revision,
            error: 'La cola cambió. Vuelve a intentarlo.'
          };
        } catch (error) {
          console.error('No se pudo añadir una canción a la cola de la cuenta.', error);
          return { success: false, error: 'No se pudo añadir la canción a la cola.' };
        }
      });
      if (requestKey) {
        accountQueueAddRequestPromisesById.set(requestKey, {
          songIds: normalizedSongIds,
          promise: mutationPromise
        });
      }
      const result = await mutationPromise;
      if (requestKey) {
        if (result?.success) {
          accountQueueAddRequestPromisesById.set(requestKey, {
            songIds: normalizedSongIds,
            result: {
              success: true,
              revision: result.revision
            }
          });
          for (const [key, value] of accountQueueAddRequestPromisesById) {
            if (accountQueueAddRequestPromisesById.size <= 1024) break;
            if (!value?.promise) accountQueueAddRequestPromisesById.delete(key);
          }
        } else if (accountQueueAddRequestPromisesById.get(requestKey)?.promise === mutationPromise) {
          accountQueueAddRequestPromisesById.delete(requestKey);
        }
      }
      acknowledge(result);
    });

    const normalizeAccountQueueSongIds = async songIds => {
      if (
        !Array.isArray(songIds)
        || songIds.length > 5000
        || songIds.some(id => !isValidObjectId(String(id)))
      ) {
        return { success: false, error: 'La cola contiene canciones no válidas.' };
      }
      const normalizedSongIds = songIds.map(id => String(id).toLowerCase());
      try {
        const existingSongIds = new Set((await Song.find({ _id: { $in: normalizedSongIds } })
          .select('_id')
          .lean()).map(song => String(song._id)));
        if (normalizedSongIds.some(id => !existingSongIds.has(id))) {
          return { success: false, error: 'La cola contiene canciones que ya no están disponibles.' };
        }
      } catch (error) {
        console.error('No se pudo validar la cola de la cuenta.', error);
        return { success: false, error: 'No se pudo validar la cola de la cuenta.' };
      }
      return { success: true, songIds: normalizedSongIds };
    };

    const getFreshAccountQueueSnapshot = async () => {
      const user = await User.findById(authenticatedUserId)
        .select('accountQueue accountQueueSourceSongIds accountQueueName accountQueueRevision')
        .lean();
      const queue = {
        revision: Math.max(0, Number(user?.accountQueueRevision) || 0),
        songIds: Array.isArray(user?.accountQueue) ? user.accountQueue.map(String) : [],
        sourceSongIds: Array.isArray(user?.accountQueueSourceSongIds)
          ? user.accountQueueSourceSongIds.map(String)
          : [],
        queueName: typeof user?.accountQueueName === 'string' && user.accountQueueName.trim()
          ? user.accountQueueName.trim()
          : 'GENERAL'
      };
      accountQueueByUser.set(authenticatedUserId, queue);
      return queue;
    };

    const persistAccountQueueUpdate = async (revision, songIds) => {
      const validated = await normalizeAccountQueueSongIds(songIds);
      if (!validated.success) return validated;
      const playback = playbackStateByUser.get(authenticatedUserId);
      if (playback?.transferPending === true) {
        return { success: false, ownerUnresponsive: true, error: 'La reproducción se está transfiriendo a otro dispositivo.' };
      }
      if (playback?.deviceId) {
        const ownerSocket = getPlaybackOwnerSocket(playback);
        if (!ownerSocket) {
          return { success: false, ownerDisconnected: true, error: 'El dispositivo que reproduce no está conectado.' };
        }
        if (
          ownerSocket.id !== socket.id
          || playbackSocketByUser.get(authenticatedUserId) !== socket.id
        ) {
          return { success: false, notOwner: true, error: 'Solo el dispositivo que reproduce puede actualizar directamente la cola.' };
        }
      }
      const previousQueue = await getFreshAccountQueueSnapshot();
      if (!Number.isInteger(revision) || revision !== previousQueue.revision) {
        socket.emit('accountQueueSnapshot', previousQueue);
        return { success: false, stale: true, revision: previousQueue.revision, error: 'La cola cambió. Vuelve a sincronizarla.' };
      }
      const normalizedSongIds = validated.songIds;
      const revisionFilter = previousQueue.revision === 0
        ? {
          $or: [
            { accountQueueRevision: 0 },
            { accountQueueRevision: { $exists: false } }
          ]
        }
        : { accountQueueRevision: previousQueue.revision };
      const persistedQueue = await User.findOneAndUpdate(
        { _id: authenticatedUserId, ...revisionFilter },
        {
          $set: { accountQueue: normalizedSongIds },
          $inc: { accountQueueRevision: 1 }
        },
        { new: true }
      )
        .select('accountQueue accountQueueSourceSongIds accountQueueName accountQueueRevision')
        .lean();
      if (!persistedQueue) {
        const latestQueue = await getFreshAccountQueueSnapshot();
        socket.emit('accountQueueSnapshot', latestQueue);
        return { success: false, stale: true, revision: latestQueue.revision, error: 'La cola cambió. Vuelve a sincronizarla.' };
      }
      const queue = {
        revision: Math.max(0, Number(persistedQueue.accountQueueRevision) || 0),
        songIds: Array.isArray(persistedQueue.accountQueue)
          ? persistedQueue.accountQueue.map(String)
          : [],
        sourceSongIds: Array.isArray(persistedQueue.accountQueueSourceSongIds)
          ? persistedQueue.accountQueueSourceSongIds.map(String)
          : [],
        queueName: typeof persistedQueue.accountQueueName === 'string' && persistedQueue.accountQueueName.trim()
          ? persistedQueue.accountQueueName.trim()
          : 'GENERAL'
      };
      accountQueueByUser.set(authenticatedUserId, queue);
      io.to(`user:${authenticatedUserId}`).emit('accountQueueSnapshot', queue);
      syncListenTogetherJamQueue(authenticatedUserId, queue);
      return { success: true, revision: queue.revision };
    };

    socket.on('accountQueueUpdateRequest', async ({ revision, songIds } = {}, acknowledge = () => {}) => {
      const result = await runAccountQueueMutation(authenticatedUserId, async () => {
        try {
          return await persistAccountQueueUpdate(revision, songIds);
        } catch (error) {
          console.error('No se pudo actualizar la cola de la cuenta.', error);
          return { success: false, error: 'No se pudo actualizar la cola de la cuenta.' };
        }
      });
      acknowledge(result);
    });

    socket.on('accountQueueReplaceRequest', async ({ revision, songIds } = {}, acknowledge = () => {}) => {
      const result = await runAccountQueueMutation(authenticatedUserId, async () => {
        const validated = await normalizeAccountQueueSongIds(songIds);
        if (!validated.success) return validated;
        const playback = playbackStateByUser.get(authenticatedUserId);
        if (playback?.transferPending === true) {
          return { success: false, ownerUnresponsive: true, error: 'La reproducción se está transfiriendo a otro dispositivo.' };
        }
        if (!playback?.deviceId) return persistAccountQueueUpdate(revision, validated.songIds);
        const ownerSocket = getPlaybackOwnerSocket(playback);
        if (!ownerSocket) {
          return { success: false, ownerDisconnected: true, error: 'El dispositivo que reproduce no está conectado.' };
        }
        const queue = await getFreshAccountQueueSnapshot();
        if (!Number.isInteger(revision) || revision !== queue.revision) {
          socket.emit('accountQueueSnapshot', queue);
          return { success: false, stale: true, revision: queue.revision, error: 'La cola cambió. Vuelve a sincronizarla.' };
        }
        if (ownerSocket.id === socket.id) return persistAccountQueueUpdate(revision, validated.songIds);
        return { forwardTo: ownerSocket, revision: queue.revision, songIds: validated.songIds };
      });
      if (!result?.forwardTo) {
        acknowledge(result);
        return;
      }
      const { forwardTo, ...command } = result;
      forwardTo.timeout(15000).emit('accountQueueReplaceCommand', command, (deliveryError, response) => {
        acknowledge(deliveryError
          ? { success: false, ownerUnresponsive: true, error: 'El dispositivo que reproduce no respondió.' }
          : response || { success: false, error: 'No se pudo aplicar el cambio de cola.' });
      });
    });

    socket.on('accountQueuePlayRequest', async ({ songId, position, revision } = {}, acknowledge = () => {}) => {
      try {
        const queue = await getAccountQueueSnapshot(authenticatedUserId);
        const normalizedSongId = String(songId || '');
        if (!isValidObjectId(normalizedSongId)) {
          acknowledge({ success: false, error: 'La canción solicitada no es válida.' });
          return;
        }
        if (!isCurrentAccountQueuePlayRequest({
          requestedRevision: revision,
          currentRevision: queue.revision,
          songId: normalizedSongId,
          songIds: queue.songIds,
          sourceSongIds: queue.sourceSongIds
        })) {
          acknowledge({
            success: false,
            stale: true,
            revision: queue.revision,
            error: 'La cola cambió. Actualízala e inténtalo de nuevo.'
          });
          return;
        }
        const playback = playbackStateByUser.get(authenticatedUserId);
        const ownerSocket = playback?.deviceId ? getPlaybackOwnerSocket(playback) : null;
        if (!ownerSocket) {
          acknowledge({
            success: false,
            ownerDisconnected: true,
            error: 'El dispositivo que reproduce no está conectado.'
          });
          return;
        }
        const currentPosition = queue.songIds.indexOf(normalizedSongId);
        ownerSocket.timeout(PLAYBACK_TRANSFER_AUDIO_TIMEOUT_MS).emit(
          'accountQueuePlayCommand',
          {
            songId: normalizedSongId,
            position: currentPosition >= 0 ? currentPosition : position,
            revision: queue.revision,
            requestedRevision: revision
          },
          (deliveryError, response) => {
            acknowledge(deliveryError
              ? {
                success: false,
                ownerUnresponsive: true,
                error: 'El dispositivo que reproduce no respondió.'
              }
              : response || { success: false, error: 'No se pudo reproducir la canción.' });
          }
        );
      } catch (error) {
        console.error('No se pudo solicitar la reproducción desde la cola de la cuenta.', error);
        acknowledge({ success: false, error: 'No se pudo solicitar la reproducción de la canción.' });
      }
    });

    socket.on('playbackTakeoverRequest', (payload = {}, acknowledge = () => {}) => {
      const acknowledgeResult = typeof acknowledge === 'function' ? acknowledge : () => {};
      const deviceId = payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload.deviceId
        : null;
      if (typeof deviceId !== 'string' || !deviceId.trim() || deviceId.length > 128) {
        acknowledgeResult({ success: false, error: 'No se pudo identificar este dispositivo.' });
        return;
      }
      const playback = playbackStateByUser.get(authenticatedUserId);
      if (!playback?.songId || !playback.deviceId) {
        acknowledgeResult({ success: false, error: 'No hay una sesión de reproducción que transferir.' });
        return;
      }
      if (playback.deviceId === deviceId) {
        acknowledgeResult({ success: true, alreadyOwner: true, playback });
        return;
      }
      const ownerSocket = getPlaybackOwnerSocket(playback);
      if (
        !ownerSocket
        || !ownerSocket.connected
      ) {
        acknowledgeResult({ success: false, error: 'El dispositivo que reproduce no está conectado; no se puede confirmar la transferencia.' });
        return;
      }
      if (playback.isPlaying === false) {
        acknowledgeResult({ success: true, playback, resumeAfterTransfer: false });
        return;
      }

      ownerSocket.timeout(8000).emit(
        'playbackHandoffRequest',
        { requesterDeviceId: deviceId },
        (timeoutError, result) => {
          if (timeoutError) {
            acknowledgeResult({ success: false, error: 'El dispositivo actual no confirmó la pausa.' });
            return;
          }
          if (!result?.success || result.playback?.isPlaying !== false) {
            acknowledgeResult({ success: false, error: result?.error || 'No se pudo confirmar la pausa del dispositivo actual.' });
            return;
          }

          let pausedPlayback = playbackStateByUser.get(authenticatedUserId);
          if (pausedPlayback?.deviceId !== playback.deviceId || pausedPlayback.isPlaying !== false) {
            const pausedAt = Date.now();
            pausedPlayback = {
              ...playback,
              ...result.playback,
              deviceId: playback.deviceId,
              deviceType: playback.deviceType,
              isPlaying: false,
              sourceUpdatedAt: pausedAt,
              updatedAt: new Date(pausedAt).toISOString()
            };
            playbackStateByUser.set(authenticatedUserId, pausedPlayback);
            io.to(`user:${authenticatedUserId}`).except(ownerSocket.id).emit('playbackOwnerChanged', {
              userId: authenticatedUserId,
              playback: pausedPlayback
            });
            for (const friendId of socket.data.friendIds || []) {
              io.to(`user:${friendId}`).emit('playbackStatusChanged', {
                userId: authenticatedUserId,
                playback: pausedPlayback
              });
            }
          }
          acknowledgeResult({ success: true, playback: pausedPlayback, resumeAfterTransfer: true });
        }
      );
    });

    socket.on('playbackTransferRepairFailed', async (payload = {}, acknowledge = () => {}) => {
      const acknowledgeResult = typeof acknowledge === 'function' ? acknowledge : () => {};
      const transferId = typeof payload?.transferId === 'string' ? payload.transferId : '';
      const deviceId = socket.data.playbackDeviceId;
      const currentPlayback = playbackStateByUser.get(authenticatedUserId);
      const pendingTransfer = currentPlayback?.transferPending === true
        && currentPlayback.transferId === transferId
        && currentPlayback.transferTargetDeviceId === deviceId;
      const currentTransferOwner = currentPlayback?.transferPending !== true
        && currentPlayback?.transferId === transferId
        && currentPlayback?.deviceId === deviceId;
      if (!transferId || !deviceId || (!pendingTransfer && !currentTransferOwner)) {
        acknowledgeResult({ success: false, error: 'La transferencia ya no está vigente.' });
        return;
      }

      const failedAt = Date.now();
      const failedPlayback = {
        ...currentPlayback,
        playbackRevision: getNextPlaybackRevision(authenticatedUserId, currentPlayback),
        isPlaying: pendingTransfer && currentPlayback.resumeSourceOnTransferFailure === true,
        resumeAfterTransfer: false,
        resumeSourceOnTransferFailure: false,
        transferTargetDeviceId: '',
        transferPending: false,
        sourceUpdatedAt: failedAt,
        updatedAt: new Date(failedAt).toISOString()
      };
      const filter = pendingTransfer
        ? {
          _id: authenticatedUserId,
          'lastPlayed.transferId': transferId,
          'lastPlayed.transferPending': true,
          'lastPlayed.transferTargetDeviceId': deviceId
        }
        : {
          _id: authenticatedUserId,
          'lastPlayed.transferId': transferId,
          'lastPlayed.transferPending': { $ne: true },
          'lastPlayed.deviceId': deviceId
        };
      try {
        const savedPlayback = await User.findOneAndUpdate(
          filter,
          { $set: { lastPlayed: failedPlayback } },
          { returnDocument: 'after' }
        ).select('_id').lean();
        if (!savedPlayback) {
          acknowledgeResult({ success: true, superseded: true });
          return;
        }
        const latestPlayback = playbackStateByUser.get(authenticatedUserId);
        if (latestPlayback?.transferId === transferId) {
          publishPlaybackState(failedPlayback);
          if (pendingTransfer) {
            const transferTarget = playbackTransferTargetByUser.get(authenticatedUserId);
            if (transferTarget?.transferId === transferId) {
              playbackTransferTargetByUser.delete(authenticatedUserId);
            }
            clearPlaybackTransferLock(authenticatedUserId, transferId);
          }
        }
        acknowledgeResult({ success: true });
      } catch (error) {
        console.error('No se pudo reconciliar una transferencia fallida.', error);
        acknowledgeResult({ success: false, error: 'No se pudo sincronizar la reproducción.' });
      }
    });

    socket.on('playbackTransferRequest', async (payload = {}, acknowledge = () => {}) => {
      const acknowledgeResult = typeof acknowledge === 'function' ? acknowledge : () => {};
      const targetDeviceId = payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload.targetDeviceId
        : null;
      const requestedSongId = payload && typeof payload === 'object' && !Array.isArray(payload)
        ? String(payload.requestedSongId || '')
        : '';
      const requestId = payload && typeof payload === 'object' && !Array.isArray(payload)
        ? String(payload.requestId || '').trim()
        : '';
      const authoritative = payload?.authoritative === true;
      if (typeof targetDeviceId !== 'string' || !targetDeviceId.trim() || targetDeviceId.length > 128) {
        acknowledgeResult({ success: false, error: 'No se pudo identificar el dispositivo de destino.' });
        return;
      }
      if (requestedSongId && !isValidObjectId(requestedSongId)) {
        acknowledgeResult({ success: false, error: 'La canción solicitada para transferir no es válida.' });
        return;
      }
      if (requestId.length > 128) {
        acknowledgeResult({ success: false, error: 'La petición de transferencia no es válida.' });
        return;
      }
      if (requestedSongId) {
        try {
          if (!(await Song.exists({ _id: requestedSongId }))) {
            acknowledgeResult({ success: false, error: 'La canción solicitada ya no está disponible.' });
            return;
          }
        } catch (error) {
          console.error('No se pudo validar la canción solicitada para transferir.', error);
          acknowledgeResult({ success: false, error: 'No se pudo validar la canción solicitada.' });
          return;
        }
      }
      const normalizedTargetDeviceId = targetDeviceId.trim();
      const targetSocket = [...io.sockets.sockets.values()].find(activeSocket => (
        activeSocket.data.userId === authenticatedUserId
        && activeSocket.data.playbackDeviceId === normalizedTargetDeviceId
      ));
      if (!targetSocket) {
        acknowledgeResult({ success: false, error: 'Ese dispositivo ya no está conectado.' });
        emitPlaybackDevicesChanged();
        return;
      }
      if (hasActivePlaybackTransferLock(authenticatedUserId)) {
        acknowledgeResult({ success: false, error: 'Ya hay una transferencia de reproducción en curso.' });
        return;
      }
      let transferLockId = randomBytes(16).toString('hex');
      setPlaybackTransferLock(authenticatedUserId, transferLockId);
      const clearTransferLock = () => {
        clearPlaybackTransferLock(authenticatedUserId, transferLockId);
      };
      let transferId = '';
      const clearTransferTarget = () => {
        const transferTarget = playbackTransferTargetByUser.get(authenticatedUserId);
        if (transferTarget?.transferId === transferId) {
          playbackTransferTargetByUser.delete(authenticatedUserId);
        }
      };

      let playback = playbackStateByUser.get(authenticatedUserId);
      try {
        const persistedPlayback = (await User.findById(authenticatedUserId).select('lastPlayed').lean())?.lastPlayed;
        if (
          persistedPlayback?.songId
          && (
            !playback?.songId
            || (
              persistedPlayback.transferPending === true
              && (
                playback.transferPending !== true
                || playback.transferId !== persistedPlayback.transferId
              )
            )
            || (
              playback?.transferPending === true
              && persistedPlayback.transferPending !== true
              && playback.transferId === persistedPlayback.transferId
            )
            || (
              persistedPlayback.transferId
              && persistedPlayback.transferId !== playback?.transferId
            )
            || Number(persistedPlayback.sourceUpdatedAt) > Number(playback?.sourceUpdatedAt || 0)
          )
        ) {
          playback = persistedPlayback;
          playbackStateByUser.set(authenticatedUserId, playback);
        }
      } catch (error) {
        console.error('No se pudo recuperar el estado de reproducción para transferirlo.', error);
        clearTransferLock();
        acknowledgeResult({ success: false, error: 'No se pudo consultar la sesión de reproducción.' });
        return;
      }
      if (playbackTransferInProgressByUser.get(authenticatedUserId) !== transferLockId) {
        acknowledgeResult({ success: false, error: 'La transferencia expiró; vuelve a intentarlo.' });
        return;
      }
      if (!playback?.songId || !playback.deviceId) {
        clearTransferLock();
        acknowledgeResult({ success: false, error: 'No hay una canción activa para transferir.' });
        return;
      }
      const shouldResumeAfterTransfer = getPlaybackTransferResumeState({
        authoritative,
        requestedResumeAfterTransfer: payload?.resumeAfterTransfer,
        sourceIsPlaying: playback.isPlaying
      });
      if (
        playback.deviceId === normalizedTargetDeviceId
        && playback.transferPending !== true
        && (!requestedSongId || String(playback.songId) === requestedSongId)
        && playback.isPlaying === shouldResumeAfterTransfer
        && (!requestId || playback.transferRequestId === requestId)
      ) {
        clearTransferLock();
        acknowledgeResult({ success: true, alreadyOwner: true, requestId });
        return;
      }

      const failTransfer = async errorMessage => {
        const currentPlayback = playbackStateByUser.get(authenticatedUserId);
        if (
          currentPlayback?.transferId === transferId
          && currentPlayback.transferPending === true
        ) {
          const failedAt = Date.now();
          const failedPlayback = {
            ...currentPlayback,
            playbackRevision: getNextPlaybackRevision(authenticatedUserId, currentPlayback),
            isPlaying: currentPlayback.resumeSourceOnTransferFailure === true,
            resumeAfterTransfer: false,
            resumeSourceOnTransferFailure: false,
            transferTargetDeviceId: '',
            transferPending: false,
            sourceUpdatedAt: failedAt,
            updatedAt: new Date(failedAt).toISOString()
          };
          let rollbackPersisted = false;
          try {
            const result = await User.findOneAndUpdate(
              {
                _id: authenticatedUserId,
                'lastPlayed.transferId': transferId,
                'lastPlayed.transferPending': true
              },
              { $set: { lastPlayed: failedPlayback } },
              { returnDocument: 'after' }
            ).select('_id').lean();
            rollbackPersisted = Boolean(result);
          } catch (error) {
            console.error('No se pudo guardar la cancelación de la transferencia de reproducción.', error);
          }
          if (
            rollbackPersisted
            && playbackStateByUser.get(authenticatedUserId)?.transferId === transferId
            && playbackStateByUser.get(authenticatedUserId)?.transferPending === true
          ) {
            publishPlaybackState(failedPlayback);
          }
          if (rollbackPersisted) clearTransferTarget();
        }
        clearTransferLock();
        const latestPlayback = playbackStateByUser.get(authenticatedUserId);
        const transferSucceeded = latestPlayback?.transferId === transferId
          && latestPlayback.deviceId === normalizedTargetDeviceId
          && latestPlayback.transferPending !== true
          && latestPlayback.isPlaying === shouldResumeAfterTransfer;
        acknowledgeResult(transferSucceeded
          ? { success: true, requestId }
          : { success: false, error: errorMessage });
      };
      const finishTransfer = async () => {
        let currentPlayback = playbackStateByUser.get(authenticatedUserId);
        if (
          currentPlayback?.transferId === transferId
          && currentPlayback.transferPending === true
        ) {
          const transferredAt = Date.now();
          const transferredPlayback = {
            ...currentPlayback,
            playbackRevision: getNextPlaybackRevision(authenticatedUserId, currentPlayback),
            deviceId: normalizedTargetDeviceId,
            deviceType: targetSocket.data.playbackDeviceType,
            deviceName: normalizePlaybackDeviceName(targetSocket.data.playbackDeviceName),
            isPlaying: shouldResumeAfterTransfer,
            transferRequestId: requestId,
            resumeAfterTransfer: false,
            resumeSourceOnTransferFailure: false,
            transferTargetDeviceId: '',
            transferPending: false,
            sourceUpdatedAt: transferredAt,
            updatedAt: new Date(transferredAt).toISOString()
          };
          const savedPlayback = await User.findOneAndUpdate(
            {
              _id: authenticatedUserId,
              'lastPlayed.transferId': transferId,
              'lastPlayed.transferPending': true
            },
            { $set: { lastPlayed: transferredPlayback } },
            { returnDocument: 'after' }
          ).select('lastPlayed').lean();
          currentPlayback = playbackStateByUser.get(authenticatedUserId);
          if (
            savedPlayback
            && currentPlayback?.transferId === transferId
            && currentPlayback.transferPending === true
          ) {
            publishPlaybackState(transferredPlayback);
            currentPlayback = transferredPlayback;
          } else if (!savedPlayback && currentPlayback?.transferPending === true) {
            const persistedPlayback = (await User.findById(authenticatedUserId).select('lastPlayed').lean())?.lastPlayed;
            if (
              persistedPlayback?.transferId === transferId
              && persistedPlayback.transferPending !== true
              && persistedPlayback.deviceId === normalizedTargetDeviceId
            ) {
              playbackStateByUser.set(authenticatedUserId, persistedPlayback);
              currentPlayback = persistedPlayback;
            }
          }
        }
        const transferSucceeded = isPlaybackTransferConfirmed(currentPlayback, {
          transferId,
          targetDeviceId: normalizedTargetDeviceId,
          shouldResumeAfterTransfer
        });
        if (!transferSucceeded) {
          if (currentPlayback?.transferId === transferId) {
            await failTransfer('No se pudo confirmar la reproducción en el dispositivo de destino.');
          } else {
            clearTransferTarget();
            clearTransferLock();
            acknowledgeResult({
              success: false,
              superseded: true,
              error: 'La transferencia fue reemplazada por un estado de reproducción más reciente.'
            });
          }
          return;
        }
        playbackSocketByUser.set(authenticatedUserId, targetSocket.id);
        clearTransferTarget();
        clearTransferLock();
        acknowledgeResult({ success: true, requestId });
      };
      const sendToTarget = () => {
        if (!targetSocket.connected) {
          void failTransfer('El dispositivo de destino se desconectó durante la transferencia.');
          return;
        }
        targetSocket.timeout(PLAYBACK_TRANSFER_TIMEOUT_MS).emit(
          'playbackTransferCommand',
          {
            playback: playbackStateByUser.get(authenticatedUserId),
            transferId,
            transferRequestId: requestId,
            resumeAfterTransfer: shouldResumeAfterTransfer,
            requestedSongId
          },
          (deliveryError, result) => {
            if (deliveryError) {
              void failTransfer('El dispositivo de destino no respondió a la transferencia.');
              return;
            }
            if (!result?.success) {
              void failTransfer(result?.error || 'No se pudo iniciar la reproducción en el dispositivo de destino.');
              return;
            }
            void finishTransfer().catch(error => {
              console.error('No se pudo confirmar la transferencia de reproducción.', error);
              void failTransfer('No se pudo guardar la nueva sesión de reproducción.');
            });
          }
        );
      };
      const transferPausedPlayback = async pausedPlayback => {
        const pausedAt = Date.now();
        const pausedSourceUpdatedAt = Math.max(
          Number(pausedPlayback.sourceUpdatedAt) || 0,
          Date.parse(pausedPlayback.updatedAt || '') || 0
        );
        const previousTransferId = pausedPlayback.transferPending === true
          ? pausedPlayback.transferId
          : null;
        const resumeSourceOnTransferFailure = pausedPlayback.transferPending === true
          ? pausedPlayback.resumeSourceOnTransferFailure !== false
          : playback.isPlaying !== false;
        transferId = randomBytes(16).toString('hex');
        transferLockId = transferId;
        setPlaybackTransferLock(authenticatedUserId, transferLockId);
        const transferIntent = {
          ...pausedPlayback,
          playbackRevision: getNextPlaybackRevision(authenticatedUserId, pausedPlayback),
          cover: normalizeSharedPlaybackCover(pausedPlayback.cover),
          isPlaying: false,
          resumeAfterTransfer: shouldResumeAfterTransfer,
          resumeSourceOnTransferFailure,
          transferId,
          transferRequestId: requestId,
          transferTargetDeviceId: normalizedTargetDeviceId,
          transferPending: true,
          requestedSongId,
          sourceUpdatedAt: pausedAt,
          updatedAt: new Date(pausedAt).toISOString()
        };
        playbackTransferTargetByUser.set(authenticatedUserId, {
          deviceId: normalizedTargetDeviceId,
          transferId,
          socketId: targetSocket.id
        });
        const transferFilter = previousTransferId
          ? {
            _id: authenticatedUserId,
            'lastPlayed.transferPending': true,
            'lastPlayed.transferId': previousTransferId
          }
          : {
            _id: authenticatedUserId,
            'lastPlayed.transferPending': { $ne: true },
            'lastPlayed.deviceId': pausedPlayback.deviceId,
            ...(!authoritative && {
              $or: [
                { 'lastPlayed.sourceUpdatedAt': { $exists: false } },
                { 'lastPlayed.sourceUpdatedAt': { $lte: pausedSourceUpdatedAt } }
              ]
            })
          };
        try {
          const savedIntent = await User.findOneAndUpdate(
            transferFilter,
            { $set: { lastPlayed: transferIntent } },
            { returnDocument: 'after' }
          ).select('_id').lean();
          if (!savedIntent) throw new Error('No existe el usuario de la transferencia.');
        } catch (error) {
          console.error('No se pudo guardar la intención de transferencia de reproducción.', error);
          clearTransferTarget();
          clearTransferLock();
          acknowledgeResult({ success: false, error: 'No se pudo guardar la transferencia antes de iniciarla.' });
          return;
        }
        if (playbackTransferInProgressByUser.get(authenticatedUserId) !== transferId) {
          acknowledgeResult({ success: false, error: 'La transferencia expiró; vuelve a intentarlo.' });
          return;
        }
        playbackStateByUser.set(authenticatedUserId, transferIntent);
        publishPlaybackState(transferIntent);
        sendToTarget();
      };

      const ownerSocket = getPlaybackOwnerSocket(playback);
      if (authoritative || playback.isPlaying === false) {
        await transferPausedPlayback(playback);
        return;
      }
      if (!ownerSocket?.connected) {
        await transferPausedPlayback(playback);
        return;
      }

      ownerSocket.timeout(8000).emit(
        'playbackHandoffRequest',
        { requesterDeviceId: normalizedTargetDeviceId },
        (handoffError, result) => {
          if (playbackTransferInProgressByUser.get(authenticatedUserId) !== transferLockId) {
            acknowledgeResult({ success: false, error: 'La transferencia expiró; vuelve a intentarlo.' });
            return;
          }
          if (handoffError || !result?.success || result.playback?.isPlaying !== false) {
            clearTransferTarget();
            clearTransferLock();
            acknowledgeResult({
              success: false,
              error: handoffError
                ? 'El dispositivo que reproduce no confirmó la pausa.'
                : result?.error || 'No se pudo confirmar la pausa del dispositivo actual.'
            });
            return;
          }
          void transferPausedPlayback({
            ...playback,
            ...result.playback,
            deviceId: playback.deviceId,
            deviceType: playback.deviceType,
            resumeSourceOnTransferFailure: playback.isPlaying !== false
          });
        }
      );
    });

    socket.on('friendsChanged', () => {
      refreshFriendIds().catch(error => console.error('Error actualizando amigos del socket:', error));
    });

    socket.on('annoy', async ({ friendId } = {}, acknowledge = () => {}) => {
      const senderId = socket.data.userId;
      const normalizedFriendId = normalizeUserId(friendId);
      if (!senderId || !normalizedFriendId || !isValidObjectId(normalizedFriendId)) {
        acknowledge({ success: false, error: 'El usuario destinatario no es válido.' });
        return;
      }
      try {
        const [sender, recipient] = await Promise.all([
          User.findById(senderId).select('username friends').lean(),
          User.findById(normalizedFriendId).select('friends').lean()
        ]);
        const areFriends = sender?.friends?.some(id => String(id) === normalizedFriendId)
          && recipient?.friends?.some(id => String(id) === senderId);
        if (!areFriends) {
          acknowledge({ success: false, error: 'Solo puedes molestar a un amigo.' });
          return;
        }
        const recipientRoom = `user:${normalizedFriendId}`;
        if (!(await io.in(recipientRoom).fetchSockets()).length) {
          acknowledge({ success: false, error: 'Tu amigo no está conectado en este momento.' });
          return;
        }
        io.to(recipientRoom)
          .timeout(5000)
          .emit('annoy', {
            senderId,
            senderName: sender.username
          }, (deliveryError, responses = []) => {
            if (deliveryError) {
              acknowledge({ success: false, error: 'El dispositivo del amigo no confirmó la reproducción.' });
              return;
            }
            const playbackResult = responses.find(response => response?.success);
            acknowledge(playbackResult || {
              success: false,
              error: responses.find(response => response?.error)?.error || 'No se pudo reproducir el audio en el dispositivo del amigo.'
            });
          });
      } catch (error) {
        console.error('No se pudo enviar la molestia en tiempo real:', error);
        acknowledge({ success: false, error: 'No se pudo enviar la molestia.' });
      }
    });

    socket.on('listenTogetherQueueSessionJoin', async ({ hostId } = {}, acknowledge = () => {}) => {
      const followerId = authenticatedUserId;
      const normalizedHostId = normalizeUserId(hostId);
      if (!normalizedHostId || !isValidObjectId(normalizedHostId)) {
        acknowledge({ success: false, error: 'El anfitrión no es válido.' });
        return;
      }
      if (normalizedHostId === followerId) {
        acknowledge({ success: false, error: 'La cola entre dispositivos se sincroniza automáticamente.' });
        return;
      }
      try {
        const [follower, host] = await Promise.all([
          User.findById(followerId).select('friends').lean(),
          User.findById(normalizedHostId).select('friends').lean()
        ]);
        const areFriends = follower?.friends?.some(id => String(id) === normalizedHostId)
          && host?.friends?.some(id => String(id) === followerId);
        if (!areFriends) {
          acknowledge({ success: false, error: 'Solo puedes compartir la cola con un amigo.' });
          return;
        }
        const hostPlayback = playbackStateByUser.get(normalizedHostId);
        const mappedHostSocket = io.sockets.sockets.get(playbackSocketByUser.get(normalizedHostId));
        const isHostPlaybackSocket = candidate => (
          candidate?.data.userId === normalizedHostId
          && candidate.data.playbackDeviceId === hostPlayback?.deviceId
        );
        const hostSocket = isHostPlaybackSocket(mappedHostSocket)
          ? mappedHostSocket
          : [...io.sockets.sockets.values()].find(isHostPlaybackSocket);
        if (!hostPlayback?.deviceId || !hostSocket) {
          acknowledge({ success: false, error: 'El dispositivo que reproduce al anfitrión no está conectado.' });
          return;
        }
        const existingSessionId = listenTogetherQueueSessionByUser.get(followerId)
          || listenTogetherQueueSessionByUser.get(normalizedHostId);
        const existingSession = existingSessionId
          ? listenTogetherQueueSessions.get(existingSessionId)
          : null;
        if (existingSession && (
          existingSession.hostId !== normalizedHostId
          || existingSession.followerId !== followerId
        )) {
          acknowledge({ success: false, error: 'Uno de los usuarios ya participa en otra cola compartida.' });
          return;
        }
        const session = existingSession || (() => {
          const sessionId = randomBytes(16).toString('hex');
          const createdSession = {
            sessionId,
            hostId: normalizedHostId,
            followerId,
            hostSocketId: hostSocket.id,
            followerSocketId: socket.id,
            room: `listen-together-queue:${sessionId}`,
            queueRevision: 0,
            songIds: [],
            queueName: 'GENERAL',
            jamActive: false,
            jamRequestId: null,
            jamRequestTimer: null,
            jamQueueMutationInFlight: false,
            upcomingSongIds: []
          };
          listenTogetherQueueSessions.set(sessionId, createdSession);
          listenTogetherQueueSessionByUser.set(normalizedHostId, sessionId);
          listenTogetherQueueSessionByUser.set(followerId, sessionId);
          return createdSession;
        })();
        const previousHostSocketId = session.hostSocketId;
        const previousFollowerSocketId = session.followerSocketId;
        if (previousHostSocketId && previousHostSocketId !== hostSocket.id) {
          io.sockets.sockets.get(previousHostSocketId)?.leave(session.room);
        }
        if (previousFollowerSocketId && previousFollowerSocketId !== socket.id) {
          io.sockets.sockets.get(previousFollowerSocketId)?.leave(session.room);
        }
        session.hostSocketId = hostSocket.id;
        session.followerSocketId = socket.id;
        await Promise.all([hostSocket.join(session.room), socket.join(session.room)]);
        hostSocket.emit('listenTogetherQueueSessionStarted', {
          sessionId: session.sessionId,
          peerId: followerId,
          jamActive: session.jamActive,
          songIds: [...session.songIds],
          upcomingSongIds: [...session.upcomingSongIds],
          revision: session.queueRevision,
          queueName: session.queueName
        });
        acknowledge({
          success: true,
          sessionId: session.sessionId,
          jamActive: session.jamActive,
          songIds: [...session.songIds],
          upcomingSongIds: [...session.upcomingSongIds],
          revision: session.queueRevision,
          queueName: session.queueName
        });
      } catch (error) {
        console.error('No se pudo iniciar la cola compartida.', error);
        acknowledge({ success: false, error: 'No se pudo iniciar la cola compartida.' });
      }
    });

    socket.on('listenTogetherQueueSnapshotRequest', ({ sessionId } = {}, acknowledge = () => {}) => {
      const session = listenTogetherQueueSessions.get(String(sessionId || ''));
      if (
        !session
        || session.followerId !== authenticatedUserId
        || session.followerSocketId !== socket.id
      ) {
        acknowledge({ success: false, error: 'No tienes permiso para consultar esta cola compartida.' });
        return;
      }
      if (session.jamActive) {
        if (session.jamQueueMutationInFlight) {
          acknowledge({ success: false, error: 'La cola se está actualizando; inténtalo de nuevo.' });
          return;
        }
        io.to(session.room).emit('listenTogetherQueueSnapshot', {
          sessionId: session.sessionId,
          revision: session.queueRevision,
          songIds: [...session.songIds],
          upcomingSongIds: [...session.upcomingSongIds],
          queueName: session.queueName
        });
        acknowledge({ success: true, revision: session.queueRevision });
        return;
      }
      const hostSocket = io.sockets.sockets.get(session.hostSocketId);
      if (!hostSocket) {
        acknowledge({ success: false, error: 'El anfitrión se ha desconectado.' });
        return;
      }
      hostSocket.timeout(12000).emit(
        'listenTogetherQueueSnapshotRequest',
        { sessionId: session.sessionId },
        (timeoutError, response) => acknowledge(timeoutError
          ? { success: false, error: 'El anfitrión no respondió al snapshot de la cola.' }
          : response || { success: false, error: 'El anfitrión no pudo publicar el snapshot de la cola.' })
      );
    });

    socket.on('listenTogetherJamRequest', ({ sessionId } = {}, acknowledge = () => {}) => {
      const session = listenTogetherQueueSessions.get(String(sessionId || ''));
      if (
        !session
        || session.followerId !== authenticatedUserId
        || session.followerSocketId !== socket.id
      ) {
        acknowledge({ success: false, error: 'Sigue al anfitrión para proponer una Jam.' });
        return;
      }
      if (session.jamActive) {
        acknowledge({ success: false, error: 'La Jam ya está activa.' });
        return;
      }
      if (session.queueRevision < 1) {
        acknowledge({ success: false, error: 'La cola del anfitrión todavía se está sincronizando.' });
        return;
      }
      if (session.jamRequestId) {
        acknowledge({ success: false, error: 'La solicitud de Jam ya está pendiente.' });
        return;
      }
      const hostSocket = io.sockets.sockets.get(session.hostSocketId);
      if (!hostSocket) {
        acknowledge({ success: false, error: 'El dispositivo del anfitrión ya no está conectado.' });
        return;
      }
      const requestId = randomBytes(16).toString('hex');
      session.jamRequestId = requestId;
      session.jamRequestTimer = setTimeout(() => {
        if (
          listenTogetherQueueSessions.get(session.sessionId) !== session
          || session.jamRequestId !== requestId
        ) return;
        session.jamRequestId = null;
        session.jamRequestTimer = null;
        io.to(session.room).emit('listenTogetherJamRequestClosed', {
          sessionId: session.sessionId,
          requestId,
          reason: 'expired'
        });
      }, 30000);
      hostSocket.emit('listenTogetherJamRequestReceived', {
        sessionId: session.sessionId,
        requestId,
        followerId: session.followerId
      });
      acknowledge({ success: true, requestId });
    });

    socket.on('listenTogetherJamResponse', async ({ sessionId, requestId, accepted } = {}, acknowledge = () => {}) => {
      const session = listenTogetherQueueSessions.get(String(sessionId || ''));
      if (
        !session
        || session.hostId !== authenticatedUserId
        || session.hostSocketId !== socket.id
        || session.jamRequestId !== String(requestId || '')
        || typeof accepted !== 'boolean'
      ) {
        acknowledge({ success: false, error: 'La solicitud de Jam ya no está disponible.' });
        return;
      }
      if (session.jamRequestTimer) clearTimeout(session.jamRequestTimer);
      session.jamRequestTimer = null;
      session.jamRequestId = null;
      session.jamActive = accepted;
      if (accepted) {
        const persistedQueue = await persistListenTogetherJamQueue(session);
        if (!persistedQueue.success) {
          session.jamActive = false;
          io.to(session.room).emit('listenTogetherJamState', {
            sessionId: session.sessionId,
            requestId: String(requestId),
            active: false,
            accepted: false,
            songIds: [...session.songIds],
            upcomingSongIds: [...session.upcomingSongIds],
            revision: session.queueRevision,
            queueName: session.queueName
          });
          acknowledge(persistedQueue);
          return;
        }
      }
      io.to(session.room).emit('listenTogetherJamState', {
        sessionId: session.sessionId,
        requestId: String(requestId),
        active: accepted,
        accepted,
        songIds: [...session.songIds],
        upcomingSongIds: [...session.upcomingSongIds],
        revision: session.queueRevision,
        queueName: session.queueName
      });
      acknowledge({ success: true });
    });

    socket.on('listenTogetherJamQueueUpdateRequest', async ({ sessionId, revision, songIds } = {}, acknowledge = () => {}) => {
      const session = listenTogetherQueueSessions.get(String(sessionId || ''));
      if (
        !session
        || session.followerId !== authenticatedUserId
        || session.followerSocketId !== socket.id
        || !session.jamActive
      ) {
        acknowledge({ success: false, error: 'Solo puedes modificar la cola durante una Jam activa.' });
        return;
      }
      if (session.jamQueueMutationInFlight) {
        acknowledge({ success: false, error: 'La cola se está actualizando; inténtalo de nuevo.' });
        return;
      }
      if (
        !Number.isInteger(revision)
        || revision !== session.queueRevision
        || !Array.isArray(songIds)
        || songIds.length > 5000
        || songIds.some(id => !isValidObjectId(String(id)))
      ) {
        acknowledge({
          success: false,
          error: 'La cola cambió; vuelve a sincronizarla.',
          revision: session.queueRevision,
          songIds: [...session.upcomingSongIds],
          upcomingSongIds: [...session.upcomingSongIds]
        });
        return;
      }
      const hostSocket = io.sockets.sockets.get(session.hostSocketId);
      if (!hostSocket) {
        acknowledge({ success: false, error: 'El dispositivo del anfitrión ya no está conectado.' });
        return;
      }
      const normalizedSongIds = songIds.map(id => String(id).toLowerCase());
      session.jamQueueMutationInFlight = true;
      try {
        const existingSongIds = new Set((await Song.find({ _id: { $in: normalizedSongIds } })
          .select('_id')
          .lean()).map(song => String(song._id)));
        if (
          listenTogetherQueueSessions.get(session.sessionId) !== session
          || !session.jamActive
          || session.queueRevision !== revision
        ) {
          session.jamQueueMutationInFlight = false;
          acknowledge({ success: false, error: 'La Jam cambió; vuelve a sincronizarla.' });
          return;
        }
        if (normalizedSongIds.some(id => !existingSongIds.has(id))) {
          session.jamQueueMutationInFlight = false;
          acknowledge({ success: false, error: 'La cola contiene canciones que ya no están disponibles.' });
          return;
        }
        const requestId = randomBytes(16).toString('hex');
        hostSocket.timeout(7000).emit(
          'listenTogetherJamQueueReplaceCommand',
          { sessionId: session.sessionId, requestId, revision, songIds: normalizedSongIds },
          async (deliveryError, response) => {
            if (
              listenTogetherQueueSessions.get(session.sessionId) !== session
              || !session.jamActive
              || session.queueRevision !== revision
            ) {
              session.jamQueueMutationInFlight = false;
              acknowledge({ success: false, error: 'La Jam cambió; vuelve a sincronizarla.' });
              return;
            }
            if (deliveryError || !response?.success) {
              session.jamQueueMutationInFlight = false;
              acknowledge({
                success: false,
                error: response?.error || 'El anfitrión no pudo actualizar la cola.'
              });
              return;
            }
            const previousUpcomingSongIds = session.upcomingSongIds;
            const previousRevision = session.queueRevision;
            session.upcomingSongIds = normalizedSongIds;
            session.queueRevision += 1;
            const committedRevision = session.queueRevision;
            const persistedQueue = await persistListenTogetherJamQueue(session);
            if (
              !persistedQueue.success
              || session.queueRevision !== committedRevision
              || session.upcomingSongIds.join(',') !== normalizedSongIds.join(',')
            ) {
              if (session.queueRevision === committedRevision) {
                session.upcomingSongIds = previousUpcomingSongIds;
                session.queueRevision = previousRevision;
              }
              session.jamQueueMutationInFlight = false;
              io.to(session.room).emit('listenTogetherQueueSnapshot', {
                sessionId: session.sessionId,
                revision: session.queueRevision,
                songIds: [...session.songIds],
                upcomingSongIds: [...session.upcomingSongIds],
                queueName: session.queueName
              });
              acknowledge({
                success: false,
                error: persistedQueue.error || 'La cola compartida cambió durante la actualización.'
              });
              return;
            }
            session.jamQueueMutationInFlight = false;
            io.to(session.room).emit('listenTogetherQueueSnapshot', {
              sessionId: session.sessionId,
              revision: session.queueRevision,
              songIds: [...session.songIds],
              upcomingSongIds: [...session.upcomingSongIds],
              queueName: session.queueName
            });
            acknowledge({
              success: true,
              revision: session.queueRevision,
              upcomingSongIds: [...session.upcomingSongIds]
            });
          }
        );
      } catch (error) {
        session.jamQueueMutationInFlight = false;
        console.error('No se pudo actualizar la cola de la Jam.', error);
        acknowledge({ success: false, error: 'No se pudo actualizar la cola de la Jam.' });
      }
    });

    socket.on('listenTogetherJamPlaybackRequest', ({
      sessionId,
      action,
      songId,
      queueKind = 'source'
    } = {}, acknowledge = () => {}) => {
      const session = listenTogetherQueueSessions.get(String(sessionId || ''));
      const supportedActions = new Set(['play', 'pause', 'next', 'previous', 'playTrack']);
      const supportedQueueKinds = new Set(['source', 'upcoming', 'catalog']);
      if (
        !session
        || session.followerId !== authenticatedUserId
        || session.followerSocketId !== socket.id
        || !session.jamActive
        || !supportedActions.has(action)
        || (action === 'playTrack' && !supportedQueueKinds.has(queueKind))
      ) {
        acknowledge({ success: false, error: 'El control remoto solo está disponible durante una Jam activa.' });
        return;
      }
      const normalizedSongId = String(songId || '');
      if (action === 'playTrack' && !isValidObjectId(normalizedSongId)) {
        acknowledge({ success: false, error: 'La canción solicitada no es válida.' });
        return;
      }
      const hostSocket = io.sockets.sockets.get(session.hostSocketId);
      if (!hostSocket) {
        acknowledge({ success: false, error: 'El dispositivo del anfitrión ya no está conectado.' });
        return;
      }
      hostSocket.timeout(7000).emit(
        'listenTogetherJamPlaybackCommand',
        { sessionId: session.sessionId, action, songId: normalizedSongId, queueKind },
        (deliveryError, response) => acknowledge(deliveryError
          ? { success: false, error: 'El anfitrión no respondió al control de reproducción.' }
          : response || { success: false, error: 'No se pudo controlar la reproducción del anfitrión.' })
      );
    });

    socket.on('listenTogetherQueueAdvance', async ({
      sessionId,
      revision,
      sourceCount = 0,
      upcomingCount = 0
    } = {}, acknowledge = () => {}) => {
      const session = listenTogetherQueueSessions.get(String(sessionId || ''));
      if (!session || session.hostId !== authenticatedUserId || session.hostSocketId !== socket.id) {
        acknowledge({ success: false, error: 'Solo el anfitrión puede avanzar la cola compartida.' });
        return;
      }
      if (session.jamQueueMutationInFlight) {
        acknowledge({ success: false, error: 'La cola se está actualizando.' });
        return;
      }
      if (revision !== session.queueRevision) {
        acknowledge({
          success: false,
          stale: true,
          revision: session.queueRevision
        });
        return;
      }
      if (
        !Number.isInteger(sourceCount)
        || sourceCount < 0
        || sourceCount > session.songIds.length
        || !Number.isInteger(upcomingCount)
        || upcomingCount < 0
        || upcomingCount > session.upcomingSongIds.length
        || sourceCount + upcomingCount < 1
      ) {
        acknowledge({ success: false, error: 'El avance de la cola compartida no es válido.' });
        return;
      }
      session.jamQueueMutationInFlight = true;
      const previousSongIds = session.songIds;
      const previousUpcomingSongIds = session.upcomingSongIds;
      const previousRevision = session.queueRevision;
      session.songIds = session.songIds.slice(sourceCount);
      session.upcomingSongIds = session.upcomingSongIds.slice(upcomingCount);
      session.queueRevision += 1;
      const committedRevision = session.queueRevision;
      if (session.jamActive) {
        const persistedQueue = await persistListenTogetherJamQueue(session);
        if (
          !persistedQueue.success
          || session.queueRevision !== committedRevision
        ) {
          if (session.queueRevision === committedRevision) {
            session.songIds = previousSongIds;
            session.upcomingSongIds = previousUpcomingSongIds;
            session.queueRevision = previousRevision;
          }
          session.jamQueueMutationInFlight = false;
          acknowledge({
            success: false,
            error: persistedQueue.error || 'La cola compartida cambió durante el avance.'
          });
          return;
        }
      }
      session.jamQueueMutationInFlight = false;
      const payload = {
        sessionId: session.sessionId,
        revision: session.queueRevision,
        sourceCount,
        upcomingCount
      };
      io.to(session.room).emit('listenTogetherQueueAdvanced', payload);
      acknowledge({ success: true, revision: session.queueRevision });
    });

    socket.on('listenTogetherQueueSnapshot', async ({
      sessionId,
      songIds,
      upcomingSongIds = [],
      queueName
    } = {}, acknowledge = () => {}) => {
      const session = listenTogetherQueueSessions.get(String(sessionId || ''));
      if (!session || session.hostId !== authenticatedUserId || session.hostSocketId !== socket.id) {
        acknowledge({ success: false, error: 'No tienes permiso para actualizar esta cola compartida.' });
        return;
      }
      if (session.jamQueueMutationInFlight) {
        acknowledge({ success: false, error: 'La cola se está actualizando.' });
        return;
      }
      if (
        !Array.isArray(songIds)
        || songIds.length > 5000
        || songIds.some(id => !isValidObjectId(String(id)))
        || !Array.isArray(upcomingSongIds)
        || upcomingSongIds.length > 5000
        || upcomingSongIds.some(id => !isValidObjectId(String(id)))
      ) {
        acknowledge({ success: false, error: 'La cola compartida contiene canciones no válidas.' });
        return;
      }
      session.jamQueueMutationInFlight = true;
      try {
        const previousSongIds = session.songIds;
        const previousUpcomingSongIds = session.upcomingSongIds;
        const previousQueueName = session.queueName;
        const previousRevision = session.queueRevision;
        const normalizedSongIds = songIds.map(id => String(id).toLowerCase());
        const normalizedUpcomingSongIds = upcomingSongIds.map(id => String(id).toLowerCase());
        const normalizedQueueName = typeof queueName === 'string' && queueName.trim()
          ? queueName.trim().slice(0, 100)
          : 'GENERAL';
        const existingSongIds = new Set((await Song.find({
          _id: { $in: [...normalizedSongIds, ...normalizedUpcomingSongIds] }
        })
          .select('_id')
          .lean()).map(song => String(song._id)));
        if (
          listenTogetherQueueSessions.get(session.sessionId) !== session
          || session.queueRevision !== previousRevision
        ) {
          session.jamQueueMutationInFlight = false;
          acknowledge({ success: false, superseded: true, error: 'La sesión de cola ya terminó.' });
          return;
        }
        if (
          normalizedSongIds.some(id => !existingSongIds.has(id))
          || normalizedUpcomingSongIds.some(id => !existingSongIds.has(id))
        ) {
          session.jamQueueMutationInFlight = false;
          acknowledge({ success: false, error: 'La cola compartida contiene canciones que ya no están disponibles.' });
          return;
        }
        session.songIds = normalizedSongIds;
        session.upcomingSongIds = normalizedUpcomingSongIds;
        session.queueName = normalizedQueueName;
        session.queueRevision += 1;
        const queueRevision = session.queueRevision;
        if (session.jamActive) {
          const persistedQueue = await persistListenTogetherJamQueue(session);
          if (
            !persistedQueue.success
            || session.queueRevision !== queueRevision
          ) {
            if (session.queueRevision === queueRevision) {
              session.songIds = previousSongIds;
              session.upcomingSongIds = previousUpcomingSongIds;
              session.queueName = previousQueueName;
              session.queueRevision = previousRevision;
            }
            session.jamQueueMutationInFlight = false;
            acknowledge({
              success: false,
              error: persistedQueue.error || 'La cola compartida cambió durante la actualización.'
            });
            return;
          }
        }
        session.jamQueueMutationInFlight = false;
        io.to(session.room).emit('listenTogetherQueueSnapshot', {
          sessionId: session.sessionId,
          revision: queueRevision,
          songIds: normalizedSongIds,
          upcomingSongIds: normalizedUpcomingSongIds,
          queueName: normalizedQueueName
        });
        acknowledge({ success: true, revision: queueRevision });
      } catch (error) {
        session.jamQueueMutationInFlight = false;
        console.error('No se pudo validar la cola compartida.', error);
        acknowledge({ success: false, error: 'No se pudo validar la cola compartida.' });
      }
    });

    socket.on('listenTogetherQueueSessionLeave', ({ sessionId } = {}) => {
      const session = listenTogetherQueueSessions.get(String(sessionId || ''));
      if (!session) return;
      if (![session.hostId, session.followerId].includes(authenticatedUserId)) return;
      if (
        (session.hostId === authenticatedUserId && session.hostSocketId !== socket.id)
        || (session.followerId === authenticatedUserId && session.followerSocketId !== socket.id)
      ) return;
      removeListenTogetherQueueSession(session.sessionId);
    });

    socket.on('songChanged', async ({ excludeUserId, playback } = {}) => {
      const normalizedId = authenticatedUserId;
      if (!playback || typeof playback !== 'object' || Array.isArray(playback)) return;
      const sourceDeviceId = socket.data.playbackDeviceId;
      if (!sourceDeviceId || playback.deviceId !== sourceDeviceId) return;
      try {
        let currentPlayback = playbackStateByUser.get(normalizedId);
        const persistedPlayback = (await User.findById(normalizedId).select('lastPlayed').lean())?.lastPlayed;
        if (shouldPreferPersistedPlayback(currentPlayback, persistedPlayback)) {
          currentPlayback = persistedPlayback;
          playbackStateByUser.set(normalizedId, persistedPlayback);
        }
        const transferTarget = playbackTransferTargetByUser.get(normalizedId);
        const isAuthorizedTransferUpdate = currentPlayback?.transferPending === true
          && currentPlayback.transferTargetDeviceId === sourceDeviceId
          && currentPlayback.transferId === playback.transferId
          && transferTarget?.deviceId === sourceDeviceId
          && transferTarget.transferId === playback.transferId;
        const incomingSourceUpdatedAt = Date.parse(playback.updatedAt || '') || Date.now();
        const incomingClientSequence = Number.isSafeInteger(Number(playback.clientSequence))
          ? Number(playback.clientSequence)
          : 0;
        const currentClientSequence = Number.isSafeInteger(Number(currentPlayback?.clientSequence))
          ? Number(currentPlayback.clientSequence)
          : 0;
        const sameOwner = Boolean(
          currentPlayback?.deviceId
          && currentPlayback.deviceId === sourceDeviceId
        );
        const staleClientSequence = sameOwner
          && incomingClientSequence > 0
          && currentClientSequence > 0
          && incomingClientSequence < currentClientSequence;
        const sameSong = String(currentPlayback?.songId || '') === String(playback.songId || '');
        const lastHeardAt = playback.isPlaying === false
          ? playback.lastHeardAt
            || (sameSong && currentPlayback?.isPlaying === true ? new Date() : null)
            || (sameSong ? currentPlayback?.lastHeardAt || currentPlayback?.updatedAt : playback.updatedAt)
          : sameSong
            ? currentPlayback?.lastHeardAt
            : undefined;
        const staleOwnerUpdate = !isAuthorizedTransferUpdate
          && Number(currentPlayback?.sourceUpdatedAt) > incomingSourceUpdatedAt;
        if (
          (currentPlayback?.transferPending === true && !isAuthorizedTransferUpdate)
          || (
            currentPlayback?.deviceId
            && currentPlayback.deviceId !== sourceDeviceId
            && !isAuthorizedTransferUpdate
          )
          || staleOwnerUpdate
          || staleClientSequence
        ) {
          socket.emit('playbackOwnerChanged', {
            userId: normalizedId,
            playback: currentPlayback
          });
          return;
        }
        const friendIds = Array.isArray(socket.data.friendIds)
          ? socket.data.friendIds
          : await refreshFriendIds();
        const activeQueueSessionId = listenTogetherQueueSessionByUser.get(normalizedId);
        const activeQueueSession = activeQueueSessionId
          ? listenTogetherQueueSessions.get(activeQueueSessionId)
          : null;
        const requestedFollowingUserId = normalizeUserId(playback.followingUserId);
        const sessionFollowingUserId = activeQueueSession?.followerId === normalizedId
          ? activeQueueSession.hostId
          : '';
        const followingUserId = sessionFollowingUserId
          || (requestedFollowingUserId && friendIds.includes(requestedFollowingUserId)
            ? requestedFollowingUserId
            : '');
        let sharedPlayback = {
          ...playback,
          playbackRevision: getNextPlaybackRevision(normalizedId, currentPlayback),
          clientSequence: incomingClientSequence,
          followingUserId,
          deviceId: sourceDeviceId,
          deviceType: socket.data.playbackDeviceType,
          deviceName: normalizePlaybackDeviceName(socket.data.playbackDeviceName),
          cover: normalizeSharedPlaybackCover(playback.cover)
            || (
              sameSong
                ? normalizeSharedPlaybackCover(currentPlayback?.cover)
                : ''
            ),
          lastHeardAt,
          transferTargetDeviceId: '',
          transferPending: false,
          resumeAfterTransfer: false,
          resumeSourceOnTransferFailure: false,
          sourceUpdatedAt: incomingSourceUpdatedAt,
          updatedAt: new Date().toISOString()
        };
        if (isAuthorizedTransferUpdate) {
          const savedTransfer = await User.findOneAndUpdate(
            {
              _id: normalizedId,
              'lastPlayed.transferId': playback.transferId,
              'lastPlayed.transferPending': true,
              'lastPlayed.transferTargetDeviceId': sourceDeviceId
            },
            { $set: { lastPlayed: sharedPlayback } },
            { returnDocument: 'after' }
          ).select('lastPlayed').lean();
          if (savedTransfer?.lastPlayed) {
            sharedPlayback = savedTransfer.lastPlayed;
          } else {
            const persistedPlayback = (await User.findById(normalizedId).select('lastPlayed').lean())?.lastPlayed;
            if (
              persistedPlayback?.transferId !== playback.transferId
              || persistedPlayback.deviceId !== sourceDeviceId
              || persistedPlayback.transferPending === true
            ) {
              socket.emit('playbackOwnerChanged', {
                userId: normalizedId,
                playback: playbackStateByUser.get(normalizedId)
              });
              return;
            }
            sharedPlayback = persistedPlayback;
          }
        }
        const playbackIdentityChanged = currentPlayback?.deviceId !== sharedPlayback.deviceId
          || currentPlayback?.songId !== sharedPlayback.songId;
        const playbackStateChanged = currentPlayback?.isPlaying !== sharedPlayback.isPlaying;
        const playbackCoverChanged = normalizeSharedPlaybackCover(currentPlayback?.cover)
          !== normalizeSharedPlaybackCover(sharedPlayback.cover);
        playbackStateByUser.set(normalizedId, sharedPlayback);
        playbackSocketByUser.set(normalizedId, socket.id);
        if (
          transferTarget?.deviceId === sourceDeviceId
          && transferTarget.transferId === playback.transferId
        ) {
          playbackTransferTargetByUser.delete(normalizedId);
          clearPlaybackTransferLock(normalizedId, playback.transferId);
        }
        io.to(`user:${normalizedId}`).except(socket.id).emit('playbackOwnerChanged', {
          userId: normalizedId,
          playback: sharedPlayback
        });
        if ((playbackIdentityChanged || playbackStateChanged || playbackCoverChanged) && !isAuthorizedTransferUpdate) {
          void User.findOneAndUpdate(
            {
              _id: normalizedId,
              'lastPlayed.transferPending': { $ne: true },
              $and: [
                {
                  $or: [
                    { 'lastPlayed.deviceId': sourceDeviceId },
                    { 'lastPlayed.deviceId': { $exists: false } },
                    {
                      'lastPlayed.sourceUpdatedAt': {
                        $lt: sharedPlayback.sourceUpdatedAt
                      }
                    }
                  ]
                },
                {
                  $or: [
                    { 'lastPlayed.sourceUpdatedAt': { $exists: false } },
                    { 'lastPlayed.sourceUpdatedAt': { $lte: sharedPlayback.sourceUpdatedAt } }
                  ]
                },
                {
                  $or: [
                    { 'lastPlayed.playbackRevision': { $exists: false } },
                    { 'lastPlayed.playbackRevision': { $lt: sharedPlayback.playbackRevision } }
                  ]
                }
              ]
            },
            { $set: { lastPlayed: sharedPlayback } }
          ).catch(error => console.error('No se pudo guardar el cambio de dispositivo o canción.', error));
        }
        const normalizedExcludeId = normalizeUserId(excludeUserId);
        for (const friendId of friendIds) {
          if (normalizedExcludeId && friendId === normalizedExcludeId) continue;
          io.to(`user:${friendId}`).emit('songChanged', {
            userId: normalizedId,
            playback: sharedPlayback
          });
        }
        if (normalizedExcludeId && friendIds.includes(normalizedExcludeId)) {
          io.to(`user:${normalizedExcludeId}`).emit('playbackStatusChanged', {
            userId: normalizedId,
            playback: sharedPlayback
          });
        }
      } catch (error) {
        console.error('No se pudo difundir el estado de reproducción.', error);
      }
    });
    socket.on('disconnect', async () => {
      if (tokenExpiryTimer) clearTimeout(tokenExpiryTimer);
      const normalizedId = socket.data.userId;
      if (!normalizedId) return;
      const playback = playbackStateByUser.get(normalizedId);
      const transferTarget = playbackTransferTargetByUser.get(normalizedId);
      if (
        transferTarget
        && transferTarget.deviceId === socket.data.playbackDeviceId
        && transferTarget.socketId === socket.id
      ) {
        try {
          await repairTransferAfterTargetDisconnect(transferTarget);
        } catch (error) {
          console.error('No se pudo liberar una transferencia tras desconectar el destino.', error);
        }
      }
      const wasOwnerSocket = playbackSocketByUser.get(normalizedId) === socket.id;
      const wasOwnerDevice = Boolean(
        playback?.deviceId
        && socket.data.playbackDeviceId === playback.deviceId
      );
      if (wasOwnerSocket || wasOwnerDevice) {
        const replacementSocket = [...io.sockets.sockets.values()].find(activeSocket => (
          activeSocket.id !== socket.id
          && activeSocket.data.userId === normalizedId
          && activeSocket.data.playbackDeviceId === playback?.deviceId
        ));
        if (replacementSocket) {
          playbackSocketByUser.set(normalizedId, replacementSocket.id);
        } else {
          playbackSocketByUser.delete(normalizedId);
          if (wasOwnerDevice && playback?.isPlaying !== false) {
            const duration = Math.max(0, Number(playback.duration) || 0);
            const baseTime = Math.max(0, Number(playback.currentTime) || 0);
            const lastUpdate = Date.parse(playback.updatedAt || '');
            const elapsed = Number.isFinite(lastUpdate)
              ? Math.max(0, (Date.now() - lastUpdate) / 1000)
              : 0;
            const currentTime = duration > 0
              ? Math.min(duration, baseTime + elapsed)
              : baseTime + elapsed;
            const pausedAt = Date.now();
            const pausedPlayback = {
              ...playback,
              playbackRevision: getNextPlaybackRevision(normalizedId, playback),
              currentTime,
              isPlaying: false,
              resumeAfterTransfer: true,
              lastHeardAt: new Date(pausedAt),
              sourceUpdatedAt: pausedAt,
              updatedAt: new Date(pausedAt).toISOString()
            };
            let friendIds = socket.data.friendIds;
            if (!Array.isArray(friendIds)) {
              try {
                friendIds = await refreshFriendIds();
              } catch (error) {
                console.error('No se pudieron consultar los amigos al cerrar el dispositivo.', error);
                friendIds = [];
              }
            }
            publishPlaybackState(pausedPlayback, friendIds);
            try {
              await User.findByIdAndUpdate(normalizedId, { $set: { lastPlayed: pausedPlayback } });
            } catch (error) {
              console.error('No se pudo guardar la reproducción pausada tras cerrar el dispositivo.', error);
            }
          }
        }
      }
      emitPlaybackDevicesChanged();
      const remainingSockets = [...io.sockets.sockets.values()]
        .some(activeSocket => activeSocket.data.userId === normalizedId);
      const queueSessionId = listenTogetherQueueSessionByUser.get(normalizedId);
      const queueSession = queueSessionId ? listenTogetherQueueSessions.get(queueSessionId) : null;
      if (
        remainingSockets
        && queueSession
        && (
          (queueSession.hostId === normalizedId && queueSession.hostSocketId === socket.id)
          || (queueSession.followerId === normalizedId && queueSession.followerSocketId === socket.id)
        )
      ) {
        const replacementSocket = [...io.sockets.sockets.values()].find(activeSocket => (
          activeSocket.data.userId === normalizedId
          && activeSocket.id !== socket.id
          && (
            queueSession.hostId !== normalizedId
            || activeSocket.data.playbackDeviceId === playbackStateByUser.get(normalizedId)?.deviceId
          )
        ));
        if (replacementSocket) {
          if (queueSession.hostId === normalizedId) {
            queueSession.hostSocketId = replacementSocket.id;
            replacementSocket.join(queueSession.room);
          } else {
            queueSession.followerSocketId = replacementSocket.id;
            replacementSocket.join(queueSession.room);
          }
        }
      } else if (
        queueSession
        && (
          (queueSession.hostId === normalizedId && queueSession.hostSocketId === socket.id)
          || (queueSession.followerId === normalizedId && queueSession.followerSocketId === socket.id)
        )
      ) {
        if (queueSession.disconnectTimer) clearTimeout(queueSession.disconnectTimer);
        queueSession.disconnectTimer = setTimeout(() => {
          if (listenTogetherQueueSessions.get(queueSession.sessionId) !== queueSession) return;
          removeListenTogetherQueueSession(queueSession.sessionId);
        }, 5 * 60 * 1000);
      }
      if (remainingSockets) return;
      try {
        const user = await User.findByIdAndUpdate(
          normalizedId,
          { isOnline: false, lastActive: new Date() },
          { returnDocument: 'after' }
        ).select('friends lastActive').lean();
        for (const friendId of user?.friends || []) {
          io.to(`user:${friendId}`).emit('presenceChanged', {
            userId: normalizedId,
            isOnline: false,
            updatedAt: user.lastActive
          });
        }
      } catch (error) {
        console.error('Error actualizando presencia desconectada:', error);
      }
    });
  });
  }
  server.requestTimeout = 0;
  server.timeout = 0;
}

export default app;