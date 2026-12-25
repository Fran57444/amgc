import {
    getOfflineMedia,
    getOfflineMediaIndex,
    getOfflineAudioSongIds as getStoredOfflineAudioSongIds,
    markOfflineMediaForOfflineMode,
    saveOfflineMedia
} from './offlineStore.js';
import { isDefaultArtworkUrl } from './imageUtils.js';

const OFFLINE_RESOURCE_TIMEOUT_MS = 60000;

export function getPlaybackAudioUrl({
    cachedUrl = '',
    sourceUrl = '',
    online = false,
    offlineOnly = false
} = {}) {
    if (typeof cachedUrl === 'string' && cachedUrl.trim()) return cachedUrl;
    if (!online || offlineOnly) return '';
    return typeof sourceUrl === 'string' ? sourceUrl : '';
}

export function getDriveAudioErrorHandlingMode({
    androidNative = false,
    online = false,
    offlineOnly = false,
    autoplay = false,
    cached = false,
    fallbackStarted = false,
    playbackStartPending = false,
    isDriveAudio = false,
    errorCode
} = {}) {
    const isRecoverable = androidNative
        && online
        && !offlineOnly
        && autoplay
        && !cached
        && !fallbackStarted
        && isDriveAudio
        && [2, 4].includes(errorCode);
    if (!isRecoverable) return 'report';
    return playbackStartPending ? 'defer' : 'recover';
}

function getDriveFileId(resource, baseUrl = 'https://amgc.invalid') {
    try {
        const url = new URL(resource, baseUrl);
        const isDriveHost = /(^|\.)drive\.google\.com$/i.test(url.hostname)
            || /(^|\.)drive\.usercontent\.google\.com$/i.test(url.hostname)
            || url.hostname === 'drive.usercontent.google.com';
        if (isDriveHost) {
            const fileId = url.searchParams.get('id')
                || url.pathname.match(/\/d\/([\w-]+)/)?.[1];
            if (fileId && /^[\w-]{25,}$/.test(fileId)) return fileId;
        }
        return url.pathname.match(/^\/(?:api\/)?media\/([\w-]{25,})$/)?.[1] || null;
    } catch {
        return null;
    }
}

export function getOfflineMediaSourceIdentity(resource, baseUrl = 'https://amgc.invalid') {
    const driveFileId = getDriveFileId(resource, baseUrl);
    return driveFileId
        ? `drive:${driveFileId}`
        : new URL(resource, baseUrl).href;
}

export function groupOfflineResourcesBySource(resources, resolveUrl) {
    const groups = new Map();
    for (const [key, url] of resources) {
        const resolvedUrl = resolveUrl(url);
        const identity = getOfflineMediaSourceIdentity(resolvedUrl);
        let group = groups.get(identity);
        if (!group) {
            group = { identity, items: [] };
            groups.set(identity, group);
        }
        group.items.push({ key, url, resolvedUrl });
    }
    return groups;
}

export function createOfflineMediaManager({ apiUrl, getState, updateStatus, getActiveObjectUrl }) {
    const objectUrls = new Map();
    const retiredObjectUrls = new Set();
    let syncInProgress = false;
    let syncRequested = false;
    let cacheCompleted = 0;
    let cacheTotal = 0;

    function releaseRetiredObjectUrls() {
        const activeObjectUrl = getActiveObjectUrl();
        retiredObjectUrls.forEach(objectUrl => {
            if (objectUrl === activeObjectUrl) return;
            URL.revokeObjectURL(objectUrl);
            retiredObjectUrls.delete(objectUrl);
        });
    }

    function getOfflineResourceUrl(resource) {
        const apiOrigin = new URL(apiUrl, window.location.origin).origin;
        const resolvedUrl = new URL(resource, window.location.href);
        if (resolvedUrl.pathname.startsWith('/mp3/')) {
            return new URL(`${resolvedUrl.pathname}${resolvedUrl.search}${resolvedUrl.hash}`, apiOrigin).href;
        }
        if (['localhost', '127.0.0.1', '[::1]'].includes(resolvedUrl.hostname)) {
            return new URL(`${resolvedUrl.pathname}${resolvedUrl.search}${resolvedUrl.hash}`, apiOrigin).href;
        }
        return resolvedUrl.href;
    }

    function sameMediaSource(left, right) {
        if (left === right) return true;
        const leftDriveId = getDriveFileId(left);
        return Boolean(leftDriveId && leftDriveId === getDriveFileId(right));
    }

    async function getOfflineAudioSongIds() {
        const songsById = new Map();
        getState().playlist.forEach(song => {
            const songId = String(song._id || song.id || '');
            if (songId && !songsById.has(songId)) songsById.set(songId, song);
        });
        return getStoredOfflineAudioSongIds((songId, cachedSource) => {
            const song = songsById.get(songId);
            const source = song?.path || song?.audioUrl;
            return !source || !cachedSource
                || sameMediaSource(cachedSource, getOfflineResourceUrl(source));
        });
    }

    async function getOfflineObjectUrl(key, expectedSource = '') {
        releaseRetiredObjectUrls();
        const record = await getOfflineMedia(key);
        if (!record?.blob || record.blob.size <= 0) return null;
        if (expectedSource && record.sourceUrl
            && !sameMediaSource(record.sourceUrl, getOfflineResourceUrl(expectedSource))) return null;
        if (objectUrls.has(key)) return objectUrls.get(key);
        const objectUrl = URL.createObjectURL(record.blob);
        objectUrls.set(key, objectUrl);
        return objectUrl;
    }

    async function downloadOfflineAudio(key, sourceUrl) {
        const fileId = getDriveFileId(sourceUrl);
        if (!fileId) return null;
        try {
            await cacheRemoteResource(key, sourceUrl, true);
        } catch (error) {
            if (!navigator.onLine || !(error.cause instanceof TypeError)) throw error;
            updateStatus(
                'No se pudo guardar esta canción en la caché web. Se reproducirá desde Google Drive, pero no estará disponible sin conexión.'
            );
            const directUrl = new URL('https://drive.google.com/uc');
            directUrl.searchParams.set('export', 'download');
            directUrl.searchParams.set('id', fileId);
            return directUrl.href;
        }
        return getOfflineObjectUrl(key, sourceUrl);
    }

    async function getOfflineImageUrl(resourceType, id, kind, key, expectedSource = '') {
        const record = await getOfflineMedia(key);
        if (!record?.blob || record.blob.size <= 0) return '';
        if (expectedSource && record.sourceUrl
            && !sameMediaSource(record.sourceUrl, getOfflineResourceUrl(expectedSource))) return '';
        if (navigator.serviceWorker?.controller) {
            return `/__offline/${resourceType}/${encodeURIComponent(String(id))}/${kind}`;
        }
        return await getOfflineObjectUrl(key) || '';
    }

    async function hydrateOfflineSongCovers(songs) {
        await Promise.all(songs.map(async song => {
            if (!song.cover || isDefaultArtworkUrl(song.cover)) return;
            song.localCover = await getOfflineImageUrl(
                'song',
                song._id,
                'cover',
                `song:${song._id}:cover`,
                song.cover
            );
        }));
    }

    async function hydrateOfflinePlaylistCovers(playlists) {
        await Promise.all(playlists.map(async playlistItem => {
            if (!playlistItem.photo || isDefaultArtworkUrl(playlistItem.photo)) return;
            playlistItem.localPhoto = await getOfflineImageUrl(
                'playlist',
                playlistItem.id,
                'photo',
                `playlist:${playlistItem.id}:photo`,
                playlistItem.photo
            );
        }));
    }

    async function cacheRemoteResource(key, resourceUrl, offlineMode = false) {
        const resolvedUrl = getOfflineResourceUrl(resourceUrl);
        const existing = await getOfflineMedia(key);
        if (existing?.blob?.size > 0 && existing.sourceUrl === resolvedUrl) {
            if (offlineMode && /^song:.+:audio$/.test(key)) {
                await markOfflineMediaForOfflineMode(key);
            }
            return false;
        }
        const resourceHost = new URL(resolvedUrl).host;
        const requestUrl = new URL(resolvedUrl);
        if (key.endsWith(':audio')) requestUrl.searchParams.set('amgcMediaType', 'audio');
        let response;
        let blob;
        let lastNetworkError;
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), OFFLINE_RESOURCE_TIMEOUT_MS);
            try {
                response = await fetch(requestUrl.href, {
                    credentials: 'omit',
                    signal: controller.signal
                });
                if (response.ok) {
                    const contentType = response.headers.get('content-type')?.toLowerCase() || '';
                    if (contentType.includes('text/html') || contentType.includes('application/json')) {
                        throw new Error('El servidor devolvió una página en lugar del recurso multimedia.');
                    }
                    blob = await response.blob();
                    break;
                }
                if (response.status !== 429 && response.status < 500) {
                    throw new Error(`El servidor respondió ${response.status} al descargar un recurso offline.`);
                }
                lastNetworkError = new Error(`El servidor respondió ${response.status}.`);
            } catch (error) {
                if (error instanceof TypeError || error.name === 'AbortError') {
                    lastNetworkError = error;
                } else {
                    throw error;
                }
            } finally {
                clearTimeout(timeoutId);
            }
            if (attempt < 2) {
                await new Promise(resolve => setTimeout(resolve, 750 * (2 ** attempt)));
            }
        }
        if (!response?.ok || !blob) {
            const error = new Error(
                `No se pudo descargar desde ${resourceHost} después de 3 intentos: ${lastNetworkError?.message || 'respuesta vacía del servidor'}`
            );
            if (lastNetworkError) error.cause = lastNetworkError;
            throw error;
        }
        if (!blob.size) throw new Error('El recurso descargado está vacío.');
        await saveOfflineMedia(key, blob, blob.type, resolvedUrl, offlineMode);
        const cachedObjectUrl = objectUrls.get(key);
        if (cachedObjectUrl) {
            objectUrls.delete(key);
            if (getActiveObjectUrl() === cachedObjectUrl) {
                retiredObjectUrls.add(cachedObjectUrl);
            } else {
                URL.revokeObjectURL(cachedObjectUrl);
            }
        }
        return true;
    }

    async function isOfflineResourceCached(key, resourceUrl) {
        const record = await getOfflineMedia(key);
        return Boolean(record?.blob?.size > 0
            && sameMediaSource(record.sourceUrl, getOfflineResourceUrl(resourceUrl)));
    }

    async function syncOfflineResources() {
        const initialState = getState();
        if (!initialState.enabled || initialState.offlineOnly
            || !initialState.accessToken || !initialState.online) return;
        if (syncInProgress) {
            syncRequested = true;
            return;
        }
        syncInProgress = true;
        let failureCount = 0;
        let downloadedResourceCount = 0;
        let firstFailure = '';
        let storageFull = false;
        try {
            do {
                syncRequested = false;
                failureCount = 0;
                firstFailure = '';
                const state = getState();
                const resources = new Map();
                const addResource = (key, url) => {
                    if (typeof url !== 'string') return;
                    const normalizedUrl = url.trim();
                    if (!normalizedUrl || /^(?:data|blob):/i.test(normalizedUrl)
                        || isDefaultArtworkUrl(normalizedUrl)) return;
                    resources.set(key, normalizedUrl);
                };
                state.playlist.forEach(song => {
                    addResource(`song:${song._id}:audio`, song.path || song.audioUrl);
                    addResource(`song:${song._id}:cover`, song.cover);
                });
                state.userPlaylists.forEach(playlistItem => {
                    addResource(`playlist:${playlistItem.id}:photo`, playlistItem.photo);
                });
                state.profilePlaylists.forEach(profilePlaylists => {
                    profilePlaylists.forEach(playlistItem => {
                        addResource(`playlist:${playlistItem.id}:photo`, playlistItem.photo);
                    });
                });
                state.playlistSavers.forEach(users => {
                    users.forEach(user => {
                        addResource(`friend:${user._id}:photo`, user.profilePhoto);
                    });
                });
                const friendsWithAvatars = [...state.currentFriends];
                state.currentFriends.forEach(friend => friendsWithAvatars.push(...(friend.friends || [])));
                friendsWithAvatars.forEach(friend => {
                    addResource(`friend:${friend._id}:photo`, friend.profilePhoto);
                });
                if (state.localUser?._id) {
                    addResource(`friend:${state.localUser._id}:photo`, state.localUser.profilePhoto);
                }

                const cachedResources = await getOfflineMediaIndex();
                for (const [key, url] of resources) {
                    if (
                        /^song:.+:audio$/.test(key)
                        && cachedResources.get(key) === getOfflineResourceUrl(url)
                    ) {
                        await markOfflineMediaForOfflineMode(key);
                    }
                }
                const missingResources = [...resources].filter(([key, url]) => (
                    cachedResources.get(key) !== getOfflineResourceUrl(url)
                ));
                cacheTotal = missingResources.length;
                cacheCompleted = 0;
                if (!cacheTotal) {
                    updateStatus('La música, las carátulas y los datos disponibles ya están guardados.');
                    continue;
                }
                const missingResourceGroups = [...groupOfflineResourcesBySource(
                    missingResources,
                    getOfflineResourceUrl
                ).values()];
                const cachedSourceKeyByIdentity = new Map();
                for (const [key, sourceUrl] of cachedResources) {
                    if (!sourceUrl) continue;
                    const identity = getOfflineMediaSourceIdentity(sourceUrl);
                    if (!cachedSourceKeyByIdentity.has(identity)) {
                        cachedSourceKeyByIdentity.set(identity, key);
                    }
                }
                updateStatus(`Descargando ${cacheTotal} recursos para uso offline…`, {
                    completed: 0,
                    total: cacheTotal
                });
                let nextResourceIndex = 0;
                const workerCount = Math.min(4, missingResourceGroups.length);
                const downloadWorker = async () => {
                    while (
                        getState().enabled
                        && getState().online
                        && !storageFull
                        && nextResourceIndex < missingResourceGroups.length
                    ) {
                        const group = missingResourceGroups[nextResourceIndex];
                        nextResourceIndex += 1;
                        try {
                            let cachedSource = null;
                            const cachedSourceKey = cachedSourceKeyByIdentity.get(group.identity);
                            if (cachedSourceKey) {
                                cachedSource = await getOfflineMedia(cachedSourceKey);
                            }
                            if (!cachedSource?.blob || cachedSource.blob.size <= 0) {
                                const primaryResource = group.items[0];
                                await cacheRemoteResource(primaryResource.key, primaryResource.url, true);
                                cachedSource = await getOfflineMedia(primaryResource.key);
                            }
                            if (!cachedSource?.blob || cachedSource.blob.size <= 0) {
                                throw new Error('No se pudo reutilizar el recurso multimedia descargado.');
                            }
                            for (const item of group.items) {
                                const existing = await getOfflineMedia(item.key);
                                if (existing?.blob?.size > 0 && existing.sourceUrl === item.resolvedUrl) {
                                    if (/^song:.+:audio$/.test(item.key)) {
                                        await markOfflineMediaForOfflineMode(item.key);
                                        const songId = item.key.match(/^song:(.+):audio$/)?.[1];
                                        if (songId) getState().onResourceDownloaded?.(item.key, songId);
                                    }
                                    continue;
                                }
                                await saveOfflineMedia(
                                    item.key,
                                    cachedSource.blob,
                                    cachedSource.contentType || cachedSource.blob.type,
                                    item.resolvedUrl,
                                    /^song:.+:audio$/.test(item.key)
                                );
                                if (/^song:.+:audio$/.test(item.key)) {
                                    const songId = item.key.match(/^song:(.+):audio$/)?.[1];
                                    if (songId) getState().onResourceDownloaded?.(item.key, songId);
                                }
                            }
                            downloadedResourceCount += group.items.length;
                        } catch (error) {
                            for (const item of group.items) {
                                let savedAfterError = false;
                                try {
                                    savedAfterError = await isOfflineResourceCached(item.key, item.url);
                                } catch (verificationError) {
                                    console.error(`No se pudo verificar la caché offline de ${item.key}.`, verificationError);
                                }
                                if (savedAfterError) {
                                    downloadedResourceCount += 1;
                                    console.warn(`El recurso ${item.key} se guardó, pero falló una operación posterior.`, error);
                                } else {
                                    failureCount += 1;
                                    if (!firstFailure) firstFailure = error.message;
                                    console.warn(`No se pudo guardar ${item.key} para uso offline.`, error);
                                }
                            }
                            if (error.name === 'QuotaExceededError') storageFull = true;
                        } finally {
                            cacheCompleted += group.items.length;
                            const failureDetails = firstFailure
                                ? `: ${firstFailure.slice(0, 180)}`
                                : '';
                            updateStatus(
                                `Descargas offline: ${cacheCompleted}/${cacheTotal}${failureCount ? ` · ${failureCount} con error${failureDetails}` : ''}.`,
                                { completed: cacheCompleted, total: cacheTotal }
                            );
                            if (storageFull) {
                                updateStatus(`Almacenamiento local lleno. Se guardaron ${cacheCompleted}/${cacheTotal} recursos; libera espacio para continuar.`, {
                                    completed: cacheCompleted,
                                    total: cacheTotal
                                });
                            }
                        }
                    }
                };
                await Promise.all(Array.from({ length: workerCount }, () => downloadWorker()));
                if (!getState().online) {
                    updateStatus(`Descarga pausada sin conexión (${cacheCompleted}/${cacheTotal}). Se reanudará al reconectar.`, {
                        completed: cacheCompleted,
                        total: cacheTotal
                    });
                    break;
                }
                if (!getState().enabled) break;
            } while (syncRequested && !storageFull);

            if (storageFull) {
                updateStatus(`Almacenamiento local lleno. Se guardaron ${cacheCompleted}/${cacheTotal} recursos; libera espacio para continuar.`, {
                    completed: cacheCompleted,
                    total: cacheTotal
                });
            } else if (failureCount && navigator.onLine && getState().enabled) {
                updateStatus(`${failureCount} recursos no se pudieron guardar. ${firstFailure}`);
            } else if (!failureCount && downloadedResourceCount > 0 && navigator.onLine && getState().enabled) {
                updateStatus('');
            }
        } catch (error) {
            console.error('No se pudo sincronizar la caché offline.', error);
            updateStatus(`No se pudo completar la caché offline: ${error.message}`);
        } finally {
            syncInProgress = false;
        }
    }

    function forgetObjectUrl(key) {
        objectUrls.delete(key);
    }

    function dispose() {
        objectUrls.forEach(objectUrl => URL.revokeObjectURL(objectUrl));
        objectUrls.clear();
        retiredObjectUrls.forEach(objectUrl => URL.revokeObjectURL(objectUrl));
        retiredObjectUrls.clear();
    }

    function getProgress() {
        return { completed: cacheCompleted, total: cacheTotal };
    }

    return {
        dispose,
        downloadOfflineAudio,
        forgetObjectUrl,
        getOfflineAudioSongIds,
        getOfflineImageUrl,
        getOfflineObjectUrl,
        getProgress,
        hydrateOfflinePlaylistCovers,
        hydrateOfflineSongCovers,
        syncOfflineResources
    };
}
