import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { buildTriangles, buildTerrain, boundsOf } from '/src/meshbuild.js';

/**
 * The 3D stage.
 *
 * One renderer and one scene are created up front and reused for every asset —
 * spinning up a WebGL context per file would be visibly slow when you are
 * moving through a list at one file per second.
 */
export class Viewer3D {
  constructor(container) {
    this.container = container;

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(45, 1, 0.01, 100000);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;

    // Three-point-ish lighting that reads well on untextured grey geometry.
    this.scene.add(new THREE.AmbientLight(0xffffff, 0.55));
    const key = new THREE.DirectionalLight(0xffffff, 1.5);
    key.position.set(1, 1.4, 1);
    this.scene.add(key);
    const fill = new THREE.DirectionalLight(0x88aaff, 0.5);
    fill.position.set(-1, 0.3, -0.8);
    this.scene.add(fill);

    this.content = new THREE.Group();
    this.scene.add(this.content);

    this.grid = new THREE.GridHelper(10, 10, 0x2c3743, 0x1c242e);
    this.grid.visible = false;
    this.scene.add(this.grid);

    this.bounds = null;
    this.running = false;
    this.disposables = [];

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.resize();
  }

  resize() {
    const { clientWidth: w, clientHeight: h } = this.container;
    if (w === 0 || h === 0) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  start() {
    if (this.running) return;
    this.running = true;
    const tick = () => {
      if (!this.running) return;
      this.frame = requestAnimationFrame(tick);
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
    };
    tick();
  }

  stop() {
    this.running = false;
    if (this.frame) cancelAnimationFrame(this.frame);
  }

  show() {
    this.container.style.display = '';
    this.resize();
    this.start();
  }

  hide() {
    this.container.style.display = 'none';
    this.stop();
  }

  /** Drop the current model and free its GPU buffers. */
  clear() {
    this.content.clear();
    for (const item of this.disposables) item.dispose();
    this.disposables = [];
    this.bounds = null;
    this.grid.visible = false;
  }

  track(resource) {
    this.disposables.push(resource);
    return resource;
  }

  /**
   * Render meshes from one of our own parsers.
   * Returns render statistics so the HUD can report what was actually drawn.
   */
  showParsedMeshes(parsed, { palette = null } = {}) {
    this.clear();

    let triangles = 0;
    let skipped = 0;
    const positionArrays = [];

    for (const mesh of parsed.meshes) {
      const built = buildTriangles(mesh);
      if (built.triangles === 0) continue;
      triangles += built.triangles;
      skipped += built.skipped;

      const geometry = this.track(new THREE.BufferGeometry());
      geometry.setAttribute('position', new THREE.BufferAttribute(built.position, 3));
      if (built.uv) geometry.setAttribute('uv', new THREE.BufferAttribute(built.uv, 2));
      geometry.computeVertexNormals();

      const material = this.track(
        new THREE.MeshStandardMaterial({
          color: pickColor(parsed, mesh, palette),
          roughness: 0.72,
          metalness: 0.05,
          side: THREE.DoubleSide,
          flatShading: false,
        })
      );

      const object = new THREE.Mesh(geometry, material);
      if (mesh.matrix) {
        object.matrixAutoUpdate = false;
        object.matrix.fromArray(mesh.matrix);
        // Bake the matrix into world space so bounds are computed correctly.
        geometry.applyMatrix4(object.matrix);
        object.matrix.identity();
      }
      positionArrays.push(geometry.attributes.position.array);
      this.content.add(object);
    }

    if (triangles === 0) return { triangles: 0, skipped, empty: true };

    this.bounds = boundsOf(positionArrays);
    this.frameContent();
    return { triangles, skipped, meshes: parsed.meshes.length, empty: false };
  }

  /** Render a DEM as a coloured heightfield. */
  showTerrain(dem) {
    this.clear();
    const built = buildTerrain(dem);
    if (built.triangles === 0) return { triangles: 0, empty: true };

    const geometry = this.track(new THREE.BufferGeometry());
    geometry.setAttribute('position', new THREE.BufferAttribute(built.position, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(built.color, 3));
    geometry.computeVertexNormals();

    const material = this.track(
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0 })
    );
    this.content.add(new THREE.Mesh(geometry, material));

    this.bounds = boundsOf([built.position]);
    this.frameContent();
    return { triangles: built.triangles, decimation: built.decimation, empty: false };
  }

  /** Render an Object3D produced by a stock three.js loader. */
  showObject3D(object) {
    this.clear();
    let triangles = 0;
    const positionArrays = [];

    object.traverse((child) => {
      if (!child.isMesh || !child.geometry) return;
      const position = child.geometry.getAttribute('position');
      if (!position) return;
      triangles += (child.geometry.index ? child.geometry.index.count : position.count) / 3;

      child.updateWorldMatrix(true, false);
      const worldPositions = position.array.slice();
      const v = new THREE.Vector3();
      for (let i = 0; i < worldPositions.length; i += 3) {
        v.set(worldPositions[i], worldPositions[i + 1], worldPositions[i + 2])
          .applyMatrix4(child.matrixWorld);
        worldPositions[i] = v.x;
        worldPositions[i + 1] = v.y;
        worldPositions[i + 2] = v.z;
      }
      positionArrays.push(worldPositions);

      this.track(child.geometry);
      // Loader materials vary wildly in quality; force something readable but
      // keep any colour or map the file actually specified.
      const source = Array.isArray(child.material) ? child.material : [child.material];
      child.material = source.map((m) => {
        const replacement = new THREE.MeshStandardMaterial({
          color: m?.color ?? new THREE.Color(0xb9c2cc),
          map: m?.map ?? null,
          roughness: 0.72,
          metalness: 0.05,
          side: THREE.DoubleSide,
        });
        if (m?.dispose) this.track(m);
        return this.track(replacement);
      });
      if (!Array.isArray(source) || source.length === 1) child.material = child.material[0];
    });

    if (triangles === 0) return { triangles: 0, empty: true };

    this.content.add(object);
    this.bounds = boundsOf(positionArrays);
    this.frameContent();
    return { triangles: Math.round(triangles), empty: false };
  }

  /** Point the camera at the current content from a pleasant three-quarter angle. */
  frameContent() {
    const bounds = this.bounds;
    if (!bounds) return;
    const [cx, cy, cz] = bounds.center;
    const radius = Math.max(bounds.radius, 1e-4);

    const distance = radius / Math.sin((this.camera.fov * Math.PI) / 360) * 1.35;
    this.camera.near = Math.max(distance / 5000, 1e-4);
    this.camera.far = distance * 40;
    this.camera.updateProjectionMatrix();

    this.camera.position.set(cx + distance * 0.62, cy + distance * 0.48, cz + distance * 0.72);
    this.controls.target.set(cx, cy, cz);
    this.controls.update();

    // Size the grid to the model and sit it under the lowest point.
    const gridSize = radius * 4;
    this.grid.geometry.dispose();
    const divisions = 10;
    const helper = new THREE.GridHelper(gridSize, divisions, 0x2c3743, 0x1c242e);
    this.grid.geometry = helper.geometry;
    helper.material.dispose();
    this.grid.position.set(cx, bounds.min[1], cz);
    this.grid.visible = true;
  }

  resetCamera() {
    this.frameContent();
  }

  dispose() {
    this.stop();
    this.resizeObserver.disconnect();
    this.clear();
    this.controls.dispose();
    this.renderer.dispose();
  }
}

/** Prefer a real material colour when the file gave us one. */
function pickColor(parsed, mesh, palette) {
  if (mesh.material?.rgb) {
    const [r, g, b] = mesh.material.rgb;
    return new THREE.Color(r, g, b).convertSRGBToLinear();
  }
  const face = mesh.faces?.[0];
  if (parsed.surfaces?.length && face) {
    const surface = parsed.surfaces[face.materialIndex];
    if (surface?.color) {
      return new THREE.Color(...surface.color).convertSRGBToLinear();
    }
  }
  if (palette && face) {
    const entry = palette[face.materialIndex % palette.length];
    if (entry) return new THREE.Color(...entry);
  }
  return new THREE.Color(0xb9c2cc);
}
