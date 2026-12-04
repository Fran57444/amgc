export function getMusicCatalogSignature(songs) {
    return JSON.stringify(songs.map(song => {
        if (!song || typeof song !== 'object') return song;
        const { localCover: _localCover, ...catalogSong } = song;
        return catalogSong;
    }));
}
