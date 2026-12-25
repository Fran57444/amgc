const DATABASE_NAME = 'amgc-offline-cache';
const DATABASE_VERSION = 3;

let databasePromise;

function openDatabase() {
    if (!('indexedDB' in globalThis)) {
        return Promise.reject(new Error('Este dispositivo no permite almacenamiento offline.'));
    }
    if (!databasePromise) {
        databasePromise = new Promise((resolve, reject) => {
            const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
            request.onupgradeneeded = () => {
                const database = request.result;
                if (!database.objectStoreNames.contains('libraries')) {
                    database.createObjectStore('libraries', { keyPath: 'userId' });
                }
                if (!database.objectStoreNames.contains('playlists')) {
                    database.createObjectStore('playlists', { keyPath: 'userId' });
                }
                if (!database.objectStoreNames.contains('friends')) {
                    database.createObjectStore('friends', { keyPath: 'userId' });
                }
                if (!database.objectStoreNames.contains('media')) {
                    database.createObjectStore('media', { keyPath: 'key' });
                }
            };
            request.onsuccess = () => {
                request.result.onversionchange = () => request.result.close();
                resolve(request.result);
            };
            request.onerror = () => reject(request.error || new Error('No se pudo abrir la caché offline.'));
            request.onblocked = () => reject(new Error('La caché offline está ocupada por otra ventana.'));
        }).catch(error => {
            databasePromise = null;
            throw error;
        });
    }
    return databasePromise;
}

async function readRecord(storeName, key) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
        const transaction = database.transaction(storeName, 'readonly');
        const request = transaction.objectStore(storeName).get(key);
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error || new Error('No se pudo leer la caché offline.'));
    });
}

async function writeRecord(storeName, record) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
        const transaction = database.transaction(storeName, 'readwrite');
        transaction.objectStore(storeName).put(record);
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error || new Error('No se pudo guardar la caché offline.'));
        transaction.onabort = () => reject(transaction.error || new Error('Se canceló el guardado offline.'));
    });
}

export async function getOfflineLibrary(userId) {
    return readRecord('libraries', String(userId));
}

export async function saveOfflineLibrary(userId, songs) {
    return writeRecord('libraries', {
        userId: String(userId),
        songs,
        updatedAt: Date.now()
    });
}

export async function getOfflinePlaylists(userId) {
    return readRecord('playlists', String(userId));
}

export async function saveOfflinePlaylists(userId, playlists) {
    return updateOfflinePlaylistsRecord(userId, existing => ({
        playlists,
        profilePlaylists: existing.profilePlaylists || {},
        playlistSavers: existing.playlistSavers || {}
    }));
}

export async function getOfflineProfilePlaylists(userId, profileUserId) {
    const record = await getOfflinePlaylists(userId);
    return record?.profilePlaylists?.[String(profileUserId)] || null;
}

export async function saveOfflineProfilePlaylists(userId, profileUserId, playlists) {
    return updateOfflinePlaylistsRecord(userId, record => ({
        playlists: record.playlists || [],
        profilePlaylists: {
            ...(record.profilePlaylists || {}),
            [String(profileUserId)]: playlists
        },
        playlistSavers: record.playlistSavers || {}
    }));
}

export async function getOfflinePlaylistSavers(userId, playlistId) {
    const record = await getOfflinePlaylists(userId);
    return record?.playlistSavers?.[String(playlistId)] || null;
}

export async function saveOfflinePlaylistSavers(userId, playlistId, data) {
    return updateOfflinePlaylistsRecord(userId, record => ({
        playlists: record.playlists || [],
        profilePlaylists: record.profilePlaylists || {},
        playlistSavers: {
            ...(record.playlistSavers || {}),
            [String(playlistId)]: data
        }
    }));
}

async function updateOfflinePlaylistsRecord(userId, update) {
    const database = await openDatabase();
    const key = String(userId);
    return new Promise((resolve, reject) => {
        const transaction = database.transaction('playlists', 'readwrite');
        const store = transaction.objectStore('playlists');
        let updatedRecord = null;
        const request = store.get(key);
        request.onsuccess = () => {
            try {
                const existing = request.result || {
                    userId: key,
                    playlists: [],
                    profilePlaylists: {},
                    playlistSavers: {}
                };
                updatedRecord = {
                    ...existing,
                    ...update(existing),
                    userId: key,
                    updatedAt: Date.now()
                };
                store.put(updatedRecord);
            } catch (error) {
                transaction.abort();
                reject(error);
            }
        };
        transaction.oncomplete = () => resolve(updatedRecord);
        transaction.onerror = () => reject(
            transaction.error || new Error('No se pudieron actualizar las playlists offline.')
        );
        transaction.onabort = () => reject(
            transaction.error || new Error('Se canceló la actualización de playlists offline.')
        );
    });
}

export async function getOfflineFriends(userId) {
    return readRecord('friends', String(userId));
}

export async function saveOfflineFriends(userId, friends) {
    return writeRecord('friends', {
        userId: String(userId),
        friends,
        updatedAt: Date.now()
    });
}

export async function getOfflineMedia(key) {
    return readRecord('media', key);
}

export function hasOfflineMediaPayload(record) {
    return Boolean(
        record?.blob?.size > 0
        || (typeof record?.localPath === 'string' && record.localPath.trim())
    );
}

export async function getOfflineMediaIndex() {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
        const transaction = database.transaction('media', 'readonly');
        const request = transaction.objectStore('media').openCursor();
        const records = new Map();
        request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) {
                resolve(records);
                return;
            }
            if (hasOfflineMediaPayload(cursor.value)) {
                records.set(cursor.value.key, cursor.value.sourceUrl || '');
            }
            cursor.continue();
        };
        request.onerror = () => reject(request.error || new Error('No se pudo leer el índice offline.'));
    });
}

export async function getOfflineAudioSongIds(isCurrentSource = null, onCachedRecord = null) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
        const transaction = database.transaction('media', 'readonly');
        const request = transaction.objectStore('media').openCursor();
        const songIds = new Set();
        request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) {
                resolve(songIds);
                return;
            }
            const record = cursor.value;
            const match = /^song:(.+):audio$/.exec(String(record.key || ''));
            try {
                if (
                    match
                    && isOfflineAudioRecord(record)
                    && (!isCurrentSource || isCurrentSource(match[1], record.sourceUrl || ''))
                ) {
                    songIds.add(match[1]);
                    onCachedRecord?.(match[1], record);
                }
                cursor.continue();
            } catch (error) {
                reject(error);
            }
        };
        request.onerror = () => reject(request.error || new Error('No se pudo leer el índice offline.'));
        transaction.onerror = () => reject(transaction.error || new Error('No se pudo leer el índice offline.'));
    });
}

export function isOfflineAudioRecord(record) {
    return Boolean(
        /^song:.+:audio$/.test(record?.key || '')
        && record?.offlineMode === true
        && hasOfflineMediaPayload(record)
    );
}

export async function markOfflineMediaForOfflineMode(key) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
        const transaction = database.transaction('media', 'readwrite');
        const store = transaction.objectStore('media');
        const request = store.get(key);
        let found = false;
        request.onsuccess = () => {
            const record = request.result;
            if (!hasOfflineMediaPayload(record)) return;
            found = true;
            if (record.offlineMode !== true) store.put({ ...record, offlineMode: true });
        };
        request.onerror = () => reject(request.error || new Error('No se pudo actualizar la caché offline.'));
        transaction.oncomplete = () => resolve(found);
        transaction.onerror = () => reject(transaction.error || new Error('No se pudo actualizar la caché offline.'));
        transaction.onabort = () => reject(transaction.error || new Error('Se canceló la actualización de la caché offline.'));
    });
}

export async function saveOfflineMedia(key, blob, contentType = '', sourceUrl = '', offlineMode = false) {
    return writeRecord('media', {
        key,
        blob,
        contentType,
        sourceUrl,
        offlineMode,
        updatedAt: Date.now()
    });
}

export async function saveOfflineMediaFile(key, localPath, contentType = '', sourceUrl = '', offlineMode = false) {
    return writeRecord('media', {
        key,
        localPath,
        contentType,
        sourceUrl,
        offlineMode,
        updatedAt: Date.now()
    });
}

export async function importOfflineStorageRecord(storeName, record) {
    if (!['libraries', 'playlists', 'friends', 'media'].includes(storeName)) {
        throw new Error('El tipo de caché offline que se intenta migrar no es válido.');
    }
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
        throw new Error('El registro de caché offline que se intenta migrar no es válido.');
    }

    let importedRecord = record;
    if (storeName === 'media' && record.blob?.__amgcBlob === true) {
        const binary = atob(record.blob.data);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) {
            bytes[index] = binary.charCodeAt(index);
        }
        importedRecord = {
            ...record,
            blob: new Blob([bytes], { type: record.blob.type || '' })
        };
    }
    await writeRecord(storeName, importedRecord);
}
