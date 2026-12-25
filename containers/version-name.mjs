export function validVersion(version) {
  return typeof version === 'string' && (version === 'legacy' ||
    (version === version.trim() &&
     /^[A-Za-z0-9](?:[A-Za-z0-9 _-]{0,62}[A-Za-z0-9])?$/.test(version) &&
     !/^(?:new|legacy|con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(version)));
}
