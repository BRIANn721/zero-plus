import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { TransformControls } from "three/addons/controls/TransformControls.js";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";

const canvas = document.querySelector("#viewport");
const viewport = document.querySelector(".viewport-wrap");
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(viewport.clientWidth, viewport.clientHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const scene = new THREE.Scene();
scene.background = new THREE.Color("#111318");

const camera = new THREE.PerspectiveCamera(42, viewport.clientWidth / viewport.clientHeight, 0.1, 100);
camera.position.set(7, 6, 9);

const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.07;
controls.minDistance = 2;
controls.maxDistance = 40;
controls.target.set(0, 1, 0);

const transformControls = new TransformControls(camera, canvas);
transformControls.size = 0.75;
transformControls.addEventListener("dragging-changed", (event) => {
  controls.enabled = !event.value;
  if (!event.value) pushHistory();
});
scene.add(transformControls.getHelper());

const modelGroup = new THREE.Group();
modelGroup.name = "Model";
scene.add(modelGroup);

const grid = new THREE.GridHelper(30, 30, "#484b57", "#292b32");
grid.position.y = -0.01;
scene.add(grid);

const floor = new THREE.Mesh(
  new THREE.PlaneGeometry(30, 30),
  new THREE.MeshStandardMaterial({ color: "#111318", roughness: 0.92, metalness: 0 })
);
floor.rotation.x = -Math.PI / 2;
floor.receiveShadow = true;
floor.name = "Ground";
scene.add(floor);

const hemiLight = new THREE.HemisphereLight("#dfe7ff", "#24212c", 1.25);
scene.add(hemiLight);

const keyLight = new THREE.DirectionalLight("#fff2df", 2.4);
keyLight.position.set(6, 9, 6);
keyLight.castShadow = true;
keyLight.shadow.mapSize.set(1024, 1024);
keyLight.shadow.camera.left = -10;
keyLight.shadow.camera.right = 10;
keyLight.shadow.camera.top = 10;
keyLight.shadow.camera.bottom = -10;
scene.add(keyLight);

const fillLight = new THREE.DirectionalLight("#9eaaff", 1);
fillLight.position.set(-6, 4, -4);
scene.add(fillLight);
let lightLevel = 0.75;

const state = {
  projectId: null,
  projectName: "Untitled model",
  selected: null,
  history: [],
  historyIndex: -1,
  isApplyingHistory: false,
  saveTimer: null,
  csrfToken: null,
  shareId: null,
  isPublic: false
};

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const objectList = $("#objectList");
const objectCount = $("#objectCount");
const toast = $("#toast");
const projectNameInput = $("#projectName");
const saveStatus = $("#saveStatus");
const savedDot = $("#savedDot");

const shapeDefinitions = {
  box: { label: "Cube", geometry: () => new THREE.BoxGeometry(1.5, 1.5, 1.5) },
  sphere: { label: "Sphere", geometry: () => new THREE.SphereGeometry(0.9, 48, 32) },
  cylinder: { label: "Cylinder", geometry: () => new THREE.CylinderGeometry(0.75, 0.75, 1.6, 48) },
  cone: { label: "Cone", geometry: () => new THREE.ConeGeometry(0.9, 1.8, 48) },
  torus: { label: "Torus", geometry: () => new THREE.TorusGeometry(0.8, 0.28, 24, 64) },
  plane: { label: "Plane", geometry: () => new THREE.PlaneGeometry(2.2, 2.2, 1, 1) }
};

const palette = ["#7c5cff", "#ff6b6b", "#ffb547", "#52d6a0", "#49b6ff", "#f06dc4", "#d7e55c"];

function showToast(message, isError = false) {
  toast.textContent = message;
  toast.classList.toggle("error", isError);
  toast.classList.add("show");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove("show"), 2800);
}

function getNextName(type) {
  const count = modelGroup.children.filter((item) => item.userData.type === type).length + 1;
  return `${shapeDefinitions[type].label} ${count}`;
}

function createObject(type, data = {}) {
  const definition = shapeDefinitions[type];
  if (!definition) throw new Error("Unknown shape.");

  const material = new THREE.MeshStandardMaterial({
    color: data.color || palette[modelGroup.children.length % palette.length],
    metalness: data.metalness ?? 0,
    roughness: data.roughness ?? 0.55
  });
  const mesh = new THREE.Mesh(definition.geometry(), material);
  mesh.name = data.name || getNextName(type);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.userData = {
    id: data.id || crypto.randomUUID(),
    type,
    name: mesh.name,
    color: material.color.getHexString(),
    metalness: material.metalness,
    roughness: material.roughness
  };

  if (data.position) mesh.position.fromArray([data.position.x, data.position.y, data.position.z]);
  else mesh.position.set(0, type === "plane" ? 0.01 : 1, 0);
  if (data.rotation) mesh.rotation.set(data.rotation.x, data.rotation.y, data.rotation.z);
  if (data.scale) mesh.scale.fromArray([data.scale.x, data.scale.y, data.scale.z]);
  if (type === "plane") mesh.rotation.x = -Math.PI / 2;

  modelGroup.add(mesh);
  selectObject(mesh);
  renderObjectList();
  pushHistory();
  return mesh;
}

function serializeScene() {
  return {
    version: 1,
    objects: modelGroup.children.map((object) => ({
      id: object.userData.id,
      name: object.name,
      type: object.userData.type,
      color: `#${object.material.color.getHexString()}`,
      metalness: object.material.metalness,
      roughness: object.material.roughness,
      position: { x: object.position.x, y: object.position.y, z: object.position.z },
      rotation: { x: object.rotation.x, y: object.rotation.y, z: object.rotation.z },
      scale: { x: object.scale.x, y: object.scale.y, z: object.scale.z }
    })),
    environment: {
      background: `#${scene.background.getHexString()}`,
      lightIntensity: lightLevel
    }
  };
}

function snapshot() {
  return JSON.stringify(serializeScene());
}

function pushHistory() {
  if (state.isApplyingHistory) return;
  const value = snapshot();
  if (state.history[state.historyIndex] === value) return;
  state.history = state.history.slice(0, state.historyIndex + 1);
  state.history.push(value);
  if (state.history.length > 60) state.history.shift();
  state.historyIndex = state.history.length - 1;
  updateHistoryButtons();
  scheduleSave();
}

function applyHistory(index) {
  if (index < 0 || index >= state.history.length) return;
  state.isApplyingHistory = true;
  state.historyIndex = index;
  loadScene(JSON.parse(state.history[index]), false);
  state.isApplyingHistory = false;
  updateHistoryButtons();
  scheduleSave();
}

function undo() {
  applyHistory(state.historyIndex - 1);
}

function redo() {
  applyHistory(state.historyIndex + 1);
}

function updateHistoryButtons() {
  $("#undoButton").disabled = state.historyIndex <= 0;
  $("#redoButton").disabled = state.historyIndex >= state.history.length - 1;
}

function clearScene() {
  transformControls.detach();
  state.selected = null;
  while (modelGroup.children.length) {
    const object = modelGroup.children.pop();
    object.geometry.dispose();
    object.material.dispose();
  }
  renderObjectList();
  updateInspector();
}

function loadScene(sceneData, recordHistory = true) {
  clearScene();
  if (!sceneData || !Array.isArray(sceneData.objects)) throw new Error("This is not a valid Gene project.");
  sceneData.objects.forEach((item) => createObject(item.type, item));
  if (sceneData.objects.length) selectObject(modelGroup.children[0]);

  if (sceneData.environment?.background) {
    scene.background.set(sceneData.environment.background);
    $("#backgroundInput").value = sceneData.environment.background;
    $("#backgroundValue").textContent = sceneData.environment.background.toUpperCase();
  }
  if (Number.isFinite(sceneData.environment?.lightIntensity)) {
    lightLevel = THREE.MathUtils.clamp(sceneData.environment.lightIntensity, 0.2, 1.5);
    keyLight.intensity = lightLevel * 3.2;
    hemiLight.intensity = lightLevel * 1.7;
    fillLight.intensity = lightLevel * 1.35;
    $("#lightInput").value = lightLevel;
    $("#lightValue").textContent = `${Math.round(lightLevel * 100)}%`;
  }
  renderObjectList();
  updateInspector();
  if (recordHistory) {
    state.history = [snapshot()];
    state.historyIndex = 0;
    updateHistoryButtons();
  }
}

function selectObject(object) {
  state.selected = object || null;
  if (object) transformControls.attach(object);
  else transformControls.detach();
  renderObjectList();
  updateInspector();
}

function renderObjectList() {
  objectCount.textContent = `${modelGroup.children.length} object${modelGroup.children.length === 1 ? "" : "s"}`;
  if (!modelGroup.children.length) {
    objectList.innerHTML = '<div class="empty-state">Add a shape to begin.</div>';
    return;
  }

  objectList.innerHTML = "";
  modelGroup.children.forEach((object) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `object-row${object === state.selected ? " active" : ""}`;
    button.dataset.id = object.userData.id;
    button.innerHTML = `
      <span class="object-swatch" style="background:#${object.material.color.getHexString()}"></span>
      <span class="object-row-name">${escapeHtml(object.name)}</span>
      <span class="object-row-type">${escapeHtml(object.userData.type)}</span>
    `;
    button.addEventListener("click", () => selectObject(object));
    objectList.append(button);
  });
}

function escapeHtml(value) {
  const element = document.createElement("span");
  element.textContent = value;
  return element.innerHTML;
}

function updateInspector() {
  const object = state.selected;
  $("#noSelection").hidden = Boolean(object);
  $("#selectionControls").hidden = !object;
  if (!object) return;

  $("#objectName").value = object.name;
  $("#objectColor").value = `#${object.material.color.getHexString()}`;
  $("#colorHex").textContent = `#${object.material.color.getHexString().toUpperCase()}`;
  $("#metallicInput").value = object.material.metalness;
  $("#metallicValue").textContent = object.material.metalness.toFixed(2);
  $("#roughnessInput").value = object.material.roughness;
  $("#roughnessValue").textContent = Math.round(object.material.roughness * 100);
  updateVectorInputs();
}

function updateVectorInputs() {
  if (!state.selected) return;
  $$("[data-vector]").forEach((input) => {
    const vector = input.dataset.vector;
    const axis = input.dataset.axis;
    const value = vector === "rotation"
      ? THREE.MathUtils.radToDeg(state.selected.rotation[axis])
      : state.selected[vector][axis];
    input.value = Number(value.toFixed(2));
  });
}

function deleteSelected() {
  if (!state.selected) return;
  const object = state.selected;
  transformControls.detach();
  modelGroup.remove(object);
  object.geometry.dispose();
  object.material.dispose();
  state.selected = null;
  renderObjectList();
  updateInspector();
  pushHistory();
  showToast("Object deleted.");
}

function duplicateSelected() {
  if (!state.selected) return;
  const source = state.selected;
  createObject(source.userData.type, {
    name: `${source.name} copy`,
    color: `#${source.material.color.getHexString()}`,
    metalness: source.material.metalness,
    roughness: source.material.roughness,
    position: { x: source.position.x + 0.5, y: source.position.y, z: source.position.z + 0.5 },
    rotation: { x: source.rotation.x, y: source.rotation.y, z: source.rotation.z },
    scale: { x: source.scale.x, y: source.scale.y, z: source.scale.z }
  });
  showToast("Object duplicated.");
}

function setTransformMode(mode) {
  transformControls.setMode(mode);
  $$(".tool-button[data-mode]").forEach((button) => {
    button.classList.toggle("active", button.dataset.mode === mode);
  });
}

function focusSelected() {
  if (!state.selected) {
    controls.target.set(0, 1, 0);
    camera.position.set(7, 6, 9);
    return;
  }
  const box = new THREE.Box3().setFromObject(state.selected);
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3()).length();
  controls.target.copy(center);
  camera.position.copy(center).add(new THREE.Vector3(size * 0.9, size * 0.7, size * 1.2));
  controls.update();
}

function resetCamera() {
  camera.position.set(7, 6, 9);
  controls.target.set(0, 1, 0);
  controls.update();
}

function markSaving() {
  savedDot.classList.add("saving");
  saveStatus.textContent = "Unsaved";
}

function scheduleSave() {
  markSaving();
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => saveProject(false), 1200);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(state.csrfToken ? { "X-CSRF-Token": state.csrfToken } : {}),
      ...options.headers
    }
  });
  const payload = response.status === 204 ? null : await response.json();
  if (!response.ok) throw new Error(payload?.error || "Request failed.");
  return payload;
}

async function initializeSession() {
  const data = await api("/api/session");
  state.csrfToken = data.csrfToken;
}

async function saveProject(showConfirmation = true) {
  clearTimeout(state.saveTimer);
  markSaving();
  const name = projectNameInput.value.trim() || "Untitled model";
  projectNameInput.value = name;
  try {
    const payload = state.projectId
      ? await api(`/api/projects/${state.projectId}`, {
        method: "PUT",
        body: JSON.stringify({ name, scene: serializeScene() })
      })
      : await api("/api/projects", {
        method: "POST",
        body: JSON.stringify({ name, scene: serializeScene() })
      });
    state.projectId = payload.project.id;
    state.projectName = payload.project.name;
    state.shareId = payload.project.shareId;
    state.isPublic = payload.project.isPublic;
    savedDot.classList.remove("saving");
    saveStatus.textContent = "Saved";
    history.replaceState(null, "", `?project=${state.projectId}`);
    if (showConfirmation) showToast("Project saved.");
  } catch (error) {
    saveStatus.textContent = "Save failed";
    savedDot.classList.remove("saving");
    showToast(error.message, true);
  }
}

async function loadProject(id) {
  try {
    const { project } = await api(`/api/projects/${id}`);
    state.projectId = project.id;
    state.projectName = project.name;
    state.shareId = project.shareId;
    state.isPublic = project.isPublic;
    projectNameInput.value = project.name;
    loadScene(project.scene);
    history.replaceState(null, "", `?project=${id}`);
    $("#projectsModal").close();
    showToast("Project loaded.");
  } catch (error) {
    showToast(error.message, true);
  }
}

async function openProjects() {
  const modal = $("#projectsModal");
  modal.showModal();
  const list = $("#projectList");
  list.innerHTML = '<div class="loading-state">Loading projects…</div>';
  try {
    const { projects } = await api("/api/projects");
    if (!projects.length) {
      list.innerHTML = '<div class="empty-state">No saved projects yet. Save this one to get started.</div>';
      return;
    }
    list.innerHTML = "";
    projects.forEach((project) => {
      const card = document.createElement("article");
      card.className = "project-card";
      card.innerHTML = `
        <div class="project-preview">◇</div>
        <div>
          <h3>${escapeHtml(project.name)}</h3>
          <p>${project.scene.objects.length} objects · ${formatDate(project.updatedAt)}</p>
        </div>
        <div class="project-card-actions">
          <button class="button secondary" data-open="${project.id}">Open</button>
          <button class="button danger" data-delete="${project.id}" aria-label="Delete ${escapeHtml(project.name)}">×</button>
        </div>
      `;
      list.append(card);
    });
    list.querySelectorAll("[data-open]").forEach((button) => {
      button.addEventListener("click", () => loadProject(button.dataset.open));
    });
    list.querySelectorAll("[data-delete]").forEach((button) => {
      button.addEventListener("click", () => deleteProject(button.dataset.delete));
    });
  } catch (error) {
    list.innerHTML = `<div class="empty-state">${escapeHtml(error.message)}</div>`;
  }
}

async function deleteProject(id) {
  if (!window.confirm("Delete this project permanently?")) return;
  try {
    await api(`/api/projects/${id}`, { method: "DELETE" });
    if (state.projectId === id) {
      state.projectId = null;
      history.replaceState(null, "", location.pathname);
    }
    openProjects();
    showToast("Project deleted.");
  } catch (error) {
    showToast(error.message, true);
  }
}

function formatDate(value) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

async function openShare() {
  if (!state.projectId) await saveProject(false);
  if (!state.projectId) return;
  const modal = $("#shareModal");
  $("#shareToggle").checked = state.isPublic;
  updateShareLink();
  modal.showModal();
}

function updateShareLink() {
  const row = $("#shareLinkRow");
  row.hidden = !state.isPublic || !state.shareId;
  if (state.shareId) $("#shareLink").value = `${location.origin}/?share=${state.shareId}`;
}

async function toggleShare() {
  if (!state.projectId) return;
  const isPublic = $("#shareToggle").checked;
  try {
    const result = await api(`/api/projects/${state.projectId}/share`, {
      method: "POST",
      body: JSON.stringify({ public: isPublic })
    });
    state.isPublic = result.isPublic;
    state.shareId = result.shareId;
    updateShareLink();
    showToast(isPublic ? "Sharing enabled." : "Sharing disabled.");
  } catch (error) {
    $("#shareToggle").checked = !isPublic;
    showToast(error.message, true);
  }
}

async function loadSharedProject(shareId) {
  try {
    const { project } = await api(`/api/shared/${shareId}`);
    state.projectId = null;
    state.projectName = `${project.name} (shared)`;
    projectNameInput.value = state.projectName;
    loadScene(project.scene);
    showToast("Shared project loaded. Save it to make your own copy.");
  } catch (error) {
    showToast(error.message, true);
  }
}

async function exportGlb() {
  if (!modelGroup.children.length) {
    showToast("Add an object before exporting.", true);
    return;
  }
  showToast("Preparing GLB…");
  try {
    const exporter = new GLTFExporter();
    const arrayBuffer = await exporter.parseAsync(modelGroup, { binary: true, onlyVisible: true });
    const blob = new Blob([arrayBuffer], { type: "model/gltf-binary" });
    downloadBlob(blob, `${sanitizeFilename(projectNameInput.value)}.glb`);
    showToast("GLB exported.");
  } catch (error) {
    showToast(`Export failed: ${error.message}`, true);
  }
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function sanitizeFilename(value) {
  return (value || "gene-model").trim().replace(/[^a-z0-9_-]+/gi, "-").replace(/^-|-$/g, "") || "gene-model";
}

async function importProject(file) {
  try {
    const data = JSON.parse(await file.text());
    loadScene(data);
    state.projectId = null;
    state.shareId = null;
    state.isPublic = false;
    projectNameInput.value = file.name.replace(/\.(gene|json)$/i, "") || "Imported model";
    history.replaceState(null, "", location.pathname);
    showToast("Project imported.");
  } catch (error) {
    showToast(`Could not import: ${error.message}`, true);
  }
}

function setupEvents() {
  $("#shapeGrid").addEventListener("click", (event) => {
    const button = event.target.closest("[data-shape]");
    if (button) createObject(button.dataset.shape);
  });

  $$(".tool-button[data-mode]").forEach((button) => {
    button.addEventListener("click", () => setTransformMode(button.dataset.mode));
  });

  transformControls.addEventListener("object-changed", () => {
    updateVectorInputs();
    if (state.selected) {
      state.selected.userData.position = state.selected.position.toArray();
      state.selected.userData.rotation = state.selected.rotation.toArray();
      state.selected.userData.scale = state.selected.scale.toArray();
    }
  });

  $$(".panel-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      $$(".panel-tab").forEach((item) => item.classList.toggle("active", item === tab));
      $("#objectTab").hidden = tab.dataset.tab !== "object";
      $("#sceneTab").hidden = tab.dataset.tab !== "scene";
    });
  });

  $("#objectName").addEventListener("change", (event) => {
    if (!state.selected) return;
    state.selected.name = event.target.value.trim() || state.selected.name;
    state.selected.userData.name = state.selected.name;
    renderObjectList();
    pushHistory();
  });

  $$("[data-vector]").forEach((input) => {
    input.addEventListener("change", () => {
      if (!state.selected) return;
      const vector = input.dataset.vector;
      const axis = input.dataset.axis;
      const value = Number(input.value);
      if (!Number.isFinite(value)) return;
      if (vector === "rotation") state.selected.rotation[axis] = THREE.MathUtils.degToRad(value);
      else state.selected[vector][axis] = vector === "scale" ? Math.max(0.01, value) : value;
      updateVectorInputs();
      pushHistory();
    });
  });

  $("#objectColor").addEventListener("input", (event) => {
    if (!state.selected) return;
    state.selected.material.color.set(event.target.value);
    state.selected.userData.color = event.target.value.slice(1);
    $("#colorHex").textContent = event.target.value.toUpperCase();
    renderObjectList();
  });
  $("#objectColor").addEventListener("change", pushHistory);

  $("#metallicInput").addEventListener("input", (event) => {
    if (!state.selected) return;
    state.selected.material.metalness = Number(event.target.value);
    $("#metallicValue").textContent = state.selected.material.metalness.toFixed(2);
  });
  $("#metallicInput").addEventListener("change", pushHistory);

  $("#roughnessInput").addEventListener("input", (event) => {
    if (!state.selected) return;
    state.selected.material.roughness = Number(event.target.value);
    $("#roughnessValue").textContent = Math.round(state.selected.material.roughness * 100);
  });
  $("#roughnessInput").addEventListener("change", pushHistory);

  $("#backgroundInput").addEventListener("input", (event) => {
    scene.background.set(event.target.value);
    floor.material.color.set(event.target.value);
    $("#backgroundValue").textContent = event.target.value.toUpperCase();
  });
  $("#backgroundInput").addEventListener("change", pushHistory);

  $("#lightInput").addEventListener("input", (event) => {
    lightLevel = Number(event.target.value);
    keyLight.intensity = lightLevel * 3.2;
    hemiLight.intensity = lightLevel * 1.7;
    fillLight.intensity = lightLevel * 1.35;
    $("#lightValue").textContent = `${Math.round(lightLevel * 100)}%`;
  });
  $("#lightInput").addEventListener("change", pushHistory);

  $("#deleteButton").addEventListener("click", deleteSelected);
  $("#duplicateButton").addEventListener("click", duplicateSelected);
  $("#focusButton").addEventListener("click", focusSelected);
  $("#resetCameraButton").addEventListener("click", resetCamera);
  $("#gridButton").addEventListener("click", () => {
    grid.visible = !grid.visible;
    floor.visible = grid.visible;
  });

  $("#undoButton").addEventListener("click", undo);
  $("#redoButton").addEventListener("click", redo);
  $("#saveButton").addEventListener("click", () => saveProject(true));
  $("#projectsButton").addEventListener("click", openProjects);
  $("#shareButton").addEventListener("click", openShare);
  $("#importButton").addEventListener("click", () => $("#importInput").click());
  $("#importInput").addEventListener("change", (event) => {
    if (event.target.files[0]) importProject(event.target.files[0]);
    event.target.value = "";
  });
  $("#exportButton").addEventListener("click", exportGlb);
  projectNameInput.addEventListener("change", () => {
    state.projectName = projectNameInput.value.trim() || "Untitled model";
    projectNameInput.value = state.projectName;
    scheduleSave();
  });

  $$("[data-close-modal]").forEach((button) => {
    button.addEventListener("click", () => button.closest("dialog").close());
  });
  $("#shareToggle").addEventListener("change", toggleShare);
  $("#copyLinkButton").addEventListener("click", async () => {
    await navigator.clipboard.writeText($("#shareLink").value);
    showToast("Link copied.");
  });

  canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const rect = canvas.getBoundingClientRect();
    const pointer = new THREE.Vector2(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1
    );
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(pointer, camera);
    const hits = raycaster.intersectObjects(modelGroup.children, false);
    selectObject(hits[0]?.object || null);
  });

  window.addEventListener("keydown", (event) => {
    const editing = ["INPUT", "TEXTAREA"].includes(document.activeElement.tagName);
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      saveProject(true);
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
      event.preventDefault();
      event.shiftKey ? redo() : undo();
      return;
    }
    if (editing) return;
    if (event.key.toLowerCase() === "a") createObject("box");
    if (event.key.toLowerCase() === "delete" || event.key === "Backspace") deleteSelected();
    if (event.key.toLowerCase() === "w") setTransformMode("translate");
    if (event.key.toLowerCase() === "e") setTransformMode("rotate");
    if (event.key.toLowerCase() === "r") setTransformMode("scale");
    if (event.key.toLowerCase() === "f") focusSelected();
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "d") {
      event.preventDefault();
      duplicateSelected();
    }
  });

  window.addEventListener("resize", () => {
    renderer.setSize(viewport.clientWidth, viewport.clientHeight);
    camera.aspect = viewport.clientWidth / viewport.clientHeight;
    camera.updateProjectionMatrix();
  });

}

function animate() {
  requestAnimationFrame(animate);
  controls.update();
  renderer.render(scene, camera);
}

async function start() {
  setupEvents();
  loadScene({ version: 1, objects: [], environment: { background: "#111318", lightIntensity: 0.75 } });
  try {
    await initializeSession();
    const params = new URLSearchParams(location.search);
    if (params.has("share")) await loadSharedProject(params.get("share"));
    else if (params.has("project")) await loadProject(params.get("project"));
  } catch (error) {
    showToast(error.message, true);
  }
  animate();
}

start();
