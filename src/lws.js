import { ParseError, latin1 } from './binary.js';

/**
 * LightWave scene reader (.LWS / .SCN).
 *
 * A scene is a plain-text list of directives: which objects to load, where to
 * put them, lights, camera and render settings. There is no geometry here — the
 * useful preview is a structured outline plus the object paths, so the triage
 * UI can tell you what a scene depends on before you decide its fate.
 */

export function isLws(buffer) {
  if (buffer.byteLength < 4) return false;
  const head = latin1(new Uint8Array(buffer, 0, Math.min(64, buffer.byteLength)));
  return /^LWSC|^LightWave/i.test(head.trimStart());
}

export function parseLws(buffer) {
  const text = latin1(new Uint8Array(buffer));
  const lines = text.split(/\r\n|\r|\n/);
  if (!/LWSC|LightWave/i.test(lines[0] ?? '')) {
    throw new ParseError('missing LWSC signature', { format: 'lws_scene' });
  }

  const objects = [];
  const images = [];
  const lights = [];
  const settings = {};
  let version = null;
  let current = null;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const spaceAt = line.indexOf(' ');
    const key = spaceAt === -1 ? line : line.slice(0, spaceAt);
    const value = spaceAt === -1 ? '' : line.slice(spaceAt + 1).trim();

    switch (key) {
      case 'LWSC':
        version = value;
        break;
      case 'LoadObject':
      case 'LoadObjectLayer':
        current = { path: normalisePath(value), name: baseName(value), keyframes: 0 };
        objects.push(current);
        break;
      case 'AddNullObject':
        current = { path: null, name: value || 'Null', isNull: true, keyframes: 0 };
        objects.push(current);
        break;
      case 'ObjectMotion':
      case 'NumChannels':
        break;
      case 'AddLight':
      case 'LightName':
        lights.push(value || `light ${lights.length + 1}`);
        break;
      case 'LoadImage':
      case 'ImageName':
        images.push(normalisePath(value));
        break;
      case 'FirstFrame':
      case 'LastFrame':
      case 'FrameStep':
      case 'FramesPerSecond':
      case 'PreviewFirstFrame':
      case 'PreviewLastFrame':
        settings[key] = value;
        break;
      default:
        if (current && /^\{?\s*-?[\d.]/.test(line) === false && key.startsWith('Key')) {
          current.keyframes++;
        }
        break;
    }
  }

  return {
    format: 'lws_scene',
    version,
    objects,
    images,
    lights,
    settings,
    summary: `${objects.length} object${objects.length === 1 ? '' : 's'}, ` +
      `${lights.length} light${lights.length === 1 ? '' : 's'}, ` +
      `${images.length} image${images.length === 1 ? '' : 's'}`,
    text,
  };
}

/** Scene files reference objects with Amiga/DOS paths; show them POSIX-style. */
function normalisePath(value) {
  return value.replace(/\\/g, '/').trim();
}

function baseName(value) {
  const parts = normalisePath(value).split('/');
  return parts[parts.length - 1] || value;
}
