const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const RISKY_EXTENSION = /\.(exe|msi|msix|bat|cmd|com|scr|pif|cpl|ps1|psm1|vbs|vbe|js|jse|mjs|wsf|wsh|hta|lnk|url|reg|dll|jar|app|command|sh|bash|zsh|scpt|workflow|dmg|pkg|apk|ipa|iso|img|html?|xhtml|shtml|mht|mhtml|svg|xml|docm|xlsm|pptm|dotm|xlam|scf|inf|chm|application|appref-ms|settingcontent-ms|library-ms|search-ms|wsc|gadget|vhd|vhdx|py|pl|rb|php|desktop|webloc|inetloc|terminal|action|one)$/i;

// A file name arrives from another device and is only ever data. Before it is
// shown or handed to the browser's save dialog, remove what could redirect the
// save path, hide the real extension or break on the other operating system.
export function safeFileName(name: unknown): string {
  let text = typeof name === 'string' ? name.normalize('NFC') : '';
  text = text
    // Control, zero-width and bidirectional override characters (extension spoofing).
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/^[\s.]+/, '')
    .replace(/[\s.]+$/, '');
  if (RESERVED_NAME.test(text)) text = `_${text}`;
  const points = Array.from(text);
  if (points.length > 200) {
    const dot = text.lastIndexOf('.');
    const extension = dot > 0 && text.length - dot <= 16 ? text.slice(dot) : '';
    text = points.slice(0, 200 - Array.from(extension).length).join('') + extension;
  }
  return text || '이름 없는 파일';
}

export function isRiskyFileName(name: string): boolean {
  return RISKY_EXTENSION.test(name);
}
