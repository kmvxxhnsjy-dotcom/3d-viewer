import { Viewer3D } from './viewer3d.js';
import { GROUPS, detect, looksLikeTga } from '/src/formats.js';
import { parseCob } from '/src/cob.js';
import { parseLwob } from '/src/lwob.js';
import { parseVideoscape } from '/src/videoscape.js';
import { parseIlbm, parsePcx } from '/src/imageformats.js';
import { parseIco } from '/src/ico.js';
import { parseDem } from '/src/dem.js';
import { parseLws } from '/src/lws.js';

/**
 * Decides how to present one file and renders it into the stage.
 *
 * Heavy loaders (three.js format loaders) are imported lazily so opening a
 * texture never pays for the model loaders, and vice versa.
 */
export class Preview {
  constructor({ canvasEl, overlayEl, hudEl }) {
    this.canvasEl = canvasEl;
    this.overlayEl = overlayEl;
    this.hudEl = hudEl;
    this.viewer = new Viewer3D(canvasEl);
    this.viewer.hide();
    this.objectUrls = [];
    this.fontFaces = [];
    this.token = 0;

    // Rasters are scaled to fill the stage rather than shown at native size —
    // a 32x32 icon is unjudgeable at 32 pixels.
    this.fitTarget = null;
    this.fitObserver = new ResizeObserver(() => this.refit());
    this.fitObserver.observe(overlayEl);
  }

  /** Size a raster to the stage, snapping to integer zoom when enlarging. */
  fitToStage(element, width, height) {
    this.fitTarget = { element, width, height };
    this.refit();
  }

  refit() {
    if (!this.fitTarget) return;
    const { element, width, height } = this.fitTarget;
    const available = Math.max(0, this.overlayEl.clientWidth - 40);
    const availableHeight = Math.max(0, this.overlayEl.clientHeight - 40);
    if (available === 0 || availableHeight === 0 || width === 0 || height === 0) return;

    const raw = Math.min(available / width, availableHeight / height);
    // Nearest-neighbour upscaling only looks right at whole-number zoom.
    const scale = raw >= 1 ? Math.floor(raw) : raw;
    element.style.width = `${Math.round(width * scale)}px`;
    element.style.height = `${Math.round(height * scale)}px`;
  }

  /**
   * @returns {Promise<{format: object, hud: string[], notice: {level:string,text:string}|null}>}
   */
  async render(asset, buffer) {
    const token = ++this.token;
    this.reset();

    const format = detect(buffer, asset.name, buffer.byteLength);
    const hud = [`${format.label}`, formatBytes(buffer.byteLength)];
    let notice = format.note ? { level: 'warn', text: format.note } : null;

    // Empty files are common in collections extracted from Mac media, where
    // the resource fork held the data. Say so plainly rather than letting a
    // decoder fail on nothing.
    if (buffer.byteLength === 0) {
      this.showEmpty(format);
      this.paintHud(['empty file', '0 B']);
      return {
        format,
        hud: ['empty file'],
        notice: {
          level: 'warn',
          text: 'This file is 0 bytes. On collections copied from Mac media this usually means the resource fork was lost during extraction — there is nothing left to recover.',
        },
      };
    }

    try {
      const outcome = await this.dispatch(format, asset, buffer);
      // A newer render started while this one was decoding; discard the result.
      if (token !== this.token) return null;
      if (outcome?.hud) hud.push(...outcome.hud);
      if (outcome?.notice) notice = outcome.notice;
    } catch (err) {
      if (token !== this.token) return null;
      this.showBlank(format, buffer, err);
      notice = { level: 'error', text: err.message };
    }

    this.paintHud(hud);
    return { format, hud, notice };
  }

  paintHud(items) {
    this.hudEl.replaceChildren(
      ...items.filter(Boolean).map((text) => {
        const pill = document.createElement('span');
        pill.className = 'hud__pill';
        pill.textContent = text;
        return pill;
      })
    );
  }

  showEmpty(format) {
    const wrap = document.createElement('div');
    wrap.className = 'preview-blank';

    const icon = document.createElement('div');
    icon.className = 'preview-blank__icon';
    icon.textContent = '∅';

    const title = document.createElement('p');
    title.className = 'preview-blank__title';
    title.textContent = 'Empty file';

    const body = document.createElement('p');
    body.className = 'preview-blank__body';
    body.textContent = `0 bytes on disk — nothing to show, whatever the ${
      format.ext ? `.${format.ext} ` : ''
    }extension claims.`;

    wrap.append(icon, title, body);
    this.overlayEl.replaceChildren(wrap);
  }

  async dispatch(format, asset, buffer) {
    switch (format.group) {
      case GROUPS.MODEL:
        return this.showModel(format, asset, buffer);
      case GROUPS.TERRAIN:
        return this.showTerrain(buffer);
      case GROUPS.SCENE:
        return this.showScene(buffer);
      case GROUPS.IMAGE:
        return this.showImage(format, asset, buffer);
      case GROUPS.FONT:
        return this.showFont(format, asset, buffer);
      case GROUPS.TEXT:
        return this.showText(buffer);
      default:
        this.showBlank(format, buffer);
        return null;
    }
  }

  /* ----------------------------------------------------------------- models */

  async showModel(format, asset, buffer) {
    this.viewer.show();

    if (format.id === 'cob') {
      const parsed = parseCob(buffer);
      const stats = this.viewer.showParsedMeshes(parsed);
      return { hud: modelHud(stats, { parts: parsed.meshes.length }) };
    }

    if (format.id === 'lwob') {
      const parsed = parseLwob(buffer);
      const stats = this.viewer.showParsedMeshes(parsed);
      return {
        hud: modelHud(stats, {
          parts: parsed.meshes.length,
          extra: parsed.surfaceNames.length ? `${parsed.surfaceNames.length} surfaces` : null,
        }),
      };
    }

    if (format.id === 'videoscape' || format.id === 'videoscape_binary') {
      const parsed = parseVideoscape(buffer);
      const stats = this.viewer.showParsedMeshes(parsed);
      return {
        hud: modelHud(stats, {}),
        notice: parsed.experimental ? { level: 'warn', text: parsed.experimentalNote } : null,
      };
    }

    if (format.id === '3ds') {
      const { TDSLoader } = await import('three/addons/loaders/TDSLoader.js');
      const object = new TDSLoader().parse(buffer, '');
      const stats = this.viewer.showObject3D(object);
      return { hud: modelHud(stats, {}) };
    }

    if (format.id === 'lwo2') {
      const { LWOLoader } = await import('three/addons/loaders/LWOLoader.js');
      const { Group } = await import('three');
      const result = new LWOLoader().parse(buffer, '', asset.name);
      const group = new Group();
      for (const mesh of result.meshes ?? []) group.add(mesh);
      const stats = this.viewer.showObject3D(group);
      return { hud: modelHud(stats, { parts: result.meshes?.length }) };
    }

    if (format.id === 'obj') {
      const { OBJLoader } = await import('three/addons/loaders/OBJLoader.js');
      const object = new OBJLoader().parse(new TextDecoder().decode(buffer));
      const stats = this.viewer.showObject3D(object);
      return { hud: modelHud(stats, {}) };
    }

    if (format.id === 'stl') {
      const { STLLoader } = await import('three/addons/loaders/STLLoader.js');
      const THREE = await import('three');
      const geometry = new STLLoader().parse(buffer);
      const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial());
      const stats = this.viewer.showObject3D(mesh);
      return { hud: modelHud(stats, {}) };
    }

    throw new Error(`no model loader for ${format.id}`);
  }

  async showTerrain(buffer) {
    this.viewer.show();
    const dem = parseDem(buffer);
    const stats = this.viewer.showTerrain(dem);
    const hud = [
      `${dem.width}x${dem.height} samples`,
      `${Math.round(dem.min)}–${Math.round(dem.max)} ${dem.info.elevationUnit}`,
      stats.decimation > 1 ? `decimated ${stats.decimation}x` : null,
    ];
    return {
      hud,
      notice: dem.info.complete
        ? null
        : {
            level: 'warn',
            text: `Only ${dem.info.decodedProfiles} of ${dem.info.declaredColumns} declared profiles decoded — the file may be truncated.`,
          },
    };
  }

  /* ----------------------------------------------------------------- scenes */

  async showScene(buffer) {
    const scene = parseLws(buffer);
    const wrap = document.createElement('div');
    wrap.className = 'scene-list';

    const addSection = (title, items, empty) => {
      const heading = document.createElement('h3');
      heading.textContent = title;
      wrap.appendChild(heading);
      const ul = document.createElement('ul');
      if (items.length === 0) {
        const li = document.createElement('li');
        li.textContent = empty;
        ul.appendChild(li);
      }
      for (const item of items) {
        const li = document.createElement('li');
        li.textContent = item;
        ul.appendChild(li);
      }
      wrap.appendChild(ul);
    };

    addSection(
      `Objects (${scene.objects.length})`,
      scene.objects.map((o) => o.path ?? `${o.name}  (null object)`),
      'none referenced'
    );
    if (scene.images.length) addSection(`Images (${scene.images.length})`, scene.images, '');
    if (scene.lights.length) addSection(`Lights (${scene.lights.length})`, scene.lights, '');

    this.overlayEl.replaceChildren(wrap);
    const frames =
      scene.settings.FirstFrame && scene.settings.LastFrame
        ? `frames ${scene.settings.FirstFrame}–${scene.settings.LastFrame}`
        : null;
    return {
      hud: [scene.summary, frames].filter(Boolean),
      notice: {
        level: 'warn',
        text: 'Scene files reference geometry stored elsewhere. Removing one does not remove the objects it loads.',
      },
    };
  }

  /* ----------------------------------------------------------------- images */

  async showImage(format, asset, buffer) {
    if (format.native) {
      const url = this.trackUrl(URL.createObjectURL(new Blob([buffer])));
      const img = await loadImage(url);
      this.overlayEl.replaceChildren(withImageClass(img));
      this.fitToStage(img, img.naturalWidth, img.naturalHeight);
      return { hud: [`${img.naturalWidth}x${img.naturalHeight}`] };
    }

    if (format.id === 'ilbm' || format.id === 'pbm') {
      const image = parseIlbm(buffer);
      this.paintRgba(image);
      return {
        hud: [
          `${image.width}x${image.height}`,
          image.info.mode,
          `${image.info.colors} colours`,
          image.info.compression,
        ],
      };
    }

    if (format.id === 'pcx') {
      const image = parsePcx(buffer);
      this.paintRgba(image);
      return { hud: [`${image.width}x${image.height}`, image.info.mode] };
    }

    if (format.id === 'ico') {
      const icon = parseIco(buffer);
      const primary = icon.images.find((i) => i.rgba) ?? null;
      const pngEntry = icon.images.find((i) => i.isPng);
      if (!primary && pngEntry) {
        const url = this.trackUrl(URL.createObjectURL(new Blob([pngEntry.png])));
        const img = await loadImage(url);
        this.overlayEl.replaceChildren(withImageClass(img));
        this.fitToStage(img, img.naturalWidth, img.naturalHeight);
      } else {
        this.paintRgba(icon);
      }
      return { hud: [`${icon.width}x${icon.height}`, `${icon.info.entries} image(s)`, ...icon.info.sizes.slice(0, 3)] };
    }

    if (format.id === 'tga') {
      if (!looksLikeTga(new Uint8Array(buffer))) {
        throw new Error('TGA header fields are not self-consistent — this file may be misnamed');
      }
      const { TGALoader } = await import('three/addons/loaders/TGALoader.js');
      const data = new TGALoader().parse(buffer);
      this.paintRgba({ width: data.width, height: data.height, rgba: data.data }, { flipY: data.flipY });
      return { hud: [`${data.width}x${data.height}`] };
    }

    if (format.id === 'tiff') {
      const { TIFFLoader } = await import('three/addons/loaders/TIFFLoader.js');
      const data = new TIFFLoader().parse(buffer);
      this.paintRgba({ width: data.width, height: data.height, rgba: data.data }, { flipY: data.flipY });
      return { hud: [`${data.width}x${data.height}`] };
    }

    throw new Error(`no image decoder for ${format.id}`);
  }

  /** Blit a decoded RGBA buffer onto a canvas sized to the image. */
  paintRgba({ width, height, rgba }, { flipY = false } = {}) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.className = 'preview-image';

    const context = canvas.getContext('2d');
    const clamped = rgba instanceof Uint8ClampedArray ? rgba : new Uint8ClampedArray(rgba.buffer ?? rgba);
    const imageData = new ImageData(clamped, width, height);

    if (flipY) {
      // Draw once, then mirror vertically via a transform on a second pass.
      const scratch = document.createElement('canvas');
      scratch.width = width;
      scratch.height = height;
      scratch.getContext('2d').putImageData(imageData, 0, 0);
      context.translate(0, height);
      context.scale(1, -1);
      context.drawImage(scratch, 0, 0);
    } else {
      context.putImageData(imageData, 0, 0);
    }

    this.overlayEl.replaceChildren(canvas);
    this.fitToStage(canvas, width, height);
  }

  /* ------------------------------------------------------------------ fonts */

  async showFont(format, asset, buffer) {
    const family = `preview-${Math.random().toString(36).slice(2)}`;
    const face = new FontFace(family, buffer);
    await face.load();
    document.fonts.add(face);
    this.fontFaces.push(face);

    const wrap = document.createElement('div');
    wrap.style.cssText = 'width:100%;padding:24px 28px;overflow:auto;';
    for (const [size, text] of [
      [46, 'Handgloves'],
      [26, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'],
      [26, 'abcdefghijklmnopqrstuvwxyz'],
      [26, '0123456789 &.,;:!?“”()[]/@#$%'],
      [15, 'The quick brown fox jumps over the lazy dog.'],
    ]) {
      const line = document.createElement('div');
      line.textContent = text;
      line.style.cssText = `font-family:"${family}";font-size:${size}px;line-height:1.35;margin-bottom:14px;color:#e5e9ef;word-break:break-word;`;
      wrap.appendChild(line);
    }
    this.overlayEl.replaceChildren(wrap);
    return { hud: [format.label] };
  }

  /* ------------------------------------------------------------------- text */

  async showText(buffer) {
    const LIMIT = 200_000;
    const slice = buffer.byteLength > LIMIT ? buffer.slice(0, LIMIT) : buffer;
    const text = new TextDecoder('utf-8', { fatal: false }).decode(slice);
    const pre = document.createElement('pre');
    pre.className = 'preview-text';
    pre.textContent = buffer.byteLength > LIMIT ? `${text}\n\n… truncated at ${LIMIT.toLocaleString()} bytes` : text;
    this.overlayEl.replaceChildren(pre);
    return { hud: [`${countLines(text)} lines`] };
  }

  /* -------------------------------------------------------------- fallback */

  showBlank(format, buffer, error) {
    const wrap = document.createElement('div');
    wrap.className = 'preview-blank';

    const icon = document.createElement('div');
    icon.className = 'preview-blank__icon';
    icon.textContent = error ? '⚠' : '◍';

    const title = document.createElement('p');
    title.className = 'preview-blank__title';
    title.textContent = error ? `Could not read this ${format.label}` : `No preview for ${format.label}`;

    const body = document.createElement('p');
    body.className = 'preview-blank__body';
    body.textContent =
      error?.message ??
      format.note ??
      'This format has no bundled decoder. The details on the right still let you judge it.';

    const hex = document.createElement('div');
    hex.className = 'preview-blank__hex';
    hex.textContent = hexDump(buffer, 64);

    wrap.append(icon, title, body, hex);
    this.overlayEl.replaceChildren(wrap);
  }

  /* ------------------------------------------------------------- lifecycle */

  reset() {
    this.fitTarget = null;
    this.viewer.clear();
    this.viewer.hide();
    this.overlayEl.replaceChildren();
    this.hudEl.replaceChildren();
    for (const url of this.objectUrls) URL.revokeObjectURL(url);
    this.objectUrls = [];
    for (const face of this.fontFaces) document.fonts.delete(face);
    this.fontFaces = [];
  }

  trackUrl(url) {
    this.objectUrls.push(url);
    return url;
  }

  resetCamera() {
    this.viewer.resetCamera();
  }
}

/* -------------------------------------------------------------- utilities */

function modelHud(stats, { parts, extra } = {}) {
  if (stats.empty) return ['no drawable geometry'];
  return [
    `${stats.triangles.toLocaleString()} triangles`,
    parts && parts > 1 ? `${parts} parts` : null,
    stats.skipped ? `${stats.skipped} faces skipped` : null,
    extra,
  ].filter(Boolean);
}

function withImageClass(img) {
  img.className = 'preview-image';
  return img;
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('the browser refused to decode this image'));
    img.src = url;
  });
}

function countLines(text) {
  let n = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n.toLocaleString();
}

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

function hexDump(buffer, limit) {
  const bytes = new Uint8Array(buffer, 0, Math.min(limit, buffer.byteLength));
  const lines = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const chunk = bytes.subarray(i, i + 16);
    const hex = [...chunk].map((b) => b.toString(16).padStart(2, '0')).join(' ').padEnd(47, ' ');
    const ascii = [...chunk].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '·')).join('');
    lines.push(`${i.toString(16).padStart(6, '0')}  ${hex}  ${ascii}`);
  }
  return lines.join('\n');
}
