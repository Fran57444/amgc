export function isDefaultArtworkUrl(source) {
    if (typeof source !== 'string' || !source.trim()) return false;
    try {
        const pathname = decodeURIComponent(new URL(source.trim(), 'https://amgc.invalid').pathname);
        return pathname.replace(/\/+$/, '').toLowerCase() === '/img/vinculo.png';
    } catch {
        const pathname = source.trim().split(/[?#]/, 1)[0].replace(/\\/g, '/');
        return /(?:^|\/)img\/vinculo\.png$/i.test(pathname);
    }
}
