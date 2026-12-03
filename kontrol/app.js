const $ = id => document.getElementById(id);
const form = $("form"), queue = $("queue"), report = $("detail");
const cameraView = $("camera-view"), cameraVideo = $("camera-video");
const shutter = $("camera-shutter"), cameraDone = $("camera-done");
const work = new Map([...$("job").options].filter(o => o.value).map(o => [o.value, o.text]));
const driveMode = document.documentElement.dataset.storage === "drive";
const photoLimit = driveMode ? 30 : 8;
const photoBudgetMb = driveMode ? 500 : 16;
const photoSizeMb = driveMode ? 50 : 15;
const megabyte = 1024 * 1024;
const totalPhotoError = `Fotoğrafların toplamı ${photoBudgetMb} MB’ı geçmemeli.`;
const driveConfig = window.sahaDriveConfig;
const hasDriveLogin = Boolean(driveConfig?.clientId && driveConfig?.projectNumber && driveConfig?.apiKey);
const driveTools = driveMode ? import("./drive.js") : null;
const drive = driveTools?.then(({driveQueue}) => driveQueue(driveConfig || {}, folder => {
  $("drive-status").textContent = folder ? "Bağlı klasör · " + folder : "";
}));
const selected = new Set();
const formatDate = new Intl.DateTimeFormat("tr-TR", {dateStyle:"long", timeZone:"Europe/Istanbul"});
const formatStamp = new Intl.DateTimeFormat("tr-TR", {dateStyle:"short", timeStyle:"short", timeZone:"Europe/Istanbul"});
let photos = [], records = [], remoteRecords = [], editId = null, cameraSession = null;
const syncing = new Set();
const deleting = new Set();
const previewUrls = new Set(), queueUrls = new Set(), reportUrls = new Set(), cameraUrls = new Set();

function notify(message, error = false) {
  $("notice").textContent = message;
  $("notice").classList.toggle("error", error);
}
function element(tag, text, className) {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text;
  if (className) item.className = className;
  return item;
}
function image(file, urls) {
  const img = element("img");
  img.alt = file.name || "Kontrol fotoğrafı";
  img.src = URL.createObjectURL(file);
  urls.add(img.src);
  return img;
}
function clearUrls(urls) {
  for (const url of urls) URL.revokeObjectURL(url);
  urls.clear();
}
function useDatabase(mode, operation) {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(driveMode ? "yds-saha-kontrolu-drive" : "yds-saha-kontrolu", 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore("entries", {keyPath:"id"});
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      const tx = db.transaction("entries", mode);
      const request = operation(tx.objectStore("entries"));
      tx.oncomplete = () => { db.close(); resolve(request.result); };
      tx.onabort = tx.onerror = () => { db.close(); reject(tx.error || request.error); };
    };
  });
}
function queueRecords() {
  const items = new Map(remoteRecords.map(item => [item.id, item]));
  for (const item of records) {
    const remote = items.get(item.id);
    if (!remote || !item.cloud || remote.updated <= item.cloud) items.set(item.id, item);
  }
  return [...items.values()].sort((a,b) => b.date.localeCompare(a.date));
}
async function api(path, options) {
  let result, payload;
  try {
    result = await fetch("/api/records" + path, options);
    payload = await result.json();
  } catch { throw new Error("Ofis kuyruğuna erişilemedi."); }
  if (!result.ok) throw new Error(payload.error || "Ofis kuyruğuna erişilemedi.");
  return payload;
}
async function refreshOffice() {
  if (driveMode) return;
  try {
    remoteRecords = (await api("")).records;
    if (!queue.hidden) renderQueue(); else showQueueCount();
  } catch {
    if (!queue.hidden) notify("Ofis kuyruğu alınamadı. Bu cihazdaki kayıtlar gösteriliyor.", true);
  }
}
function photoPayload(file) {
  return new Promise((resolve,reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const type = file.type || ({jpg:"image/jpeg",jpeg:"image/jpeg",png:"image/png",gif:"image/gif",webp:"image/webp",heic:"image/heic",heif:"image/heif",avif:"image/avif"})[file.name.split(".").pop()?.toLowerCase()];
      if (!/^image\/(jpeg|png|gif|webp|heic|heif|avif)$/.test(type)) {
        reject(new Error("Bu fotoğraf biçimi desteklenmiyor."));
        return;
      }
      resolve({name:file.name,type,data:reader.result.split(",")[1]});
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
async function recordPayload(item) {
  if (item.photos.reduce((sum, file) => sum + file.size, 0) > photoBudgetMb * megabyte)
    throw new Error(totalPhotoError);
  const encoded = [];
  for (const file of item.photos) encoded.push(await photoPayload(file));
  return {...item, photos:encoded};
}
async function sendToOffice(item) {
  if (syncing.has(item.id) || deleting.has(item.id) || !records.includes(item)) return;
  syncing.add(item.id);
  if (driveMode && !queue.hidden) renderQueue();
  try {
    const sent = driveMode ? await (await drive).send(item, async identifiers => {
      const next = {...item, ...identifiers};
      await useDatabase("readwrite", store => store.put(next));
      Object.assign(item, identifiers);
    }) : await api("/"+item.id,{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify(await recordPayload(item))});
    const acknowledged = {...item, cloud:sent.updated, pending:false};
    await useDatabase("readwrite", store => store.put(acknowledged));
    Object.assign(item, acknowledged);
    notify("Kayıt ofis kuyruğuna ulaştı.");
  } catch (error) {
    notify("Kayıt bu cihazda bekliyor. " + (error.message || "Bağlantı geldiğinde yeniden gönderebilirsiniz."), true);
  } finally {
    syncing.delete(item.id);
    if (!queue.hidden) renderQueue();
  }
}
async function fullRecord(item) {
  if (Array.isArray(item.photos)) return item;
  const remote = await api("/"+item.id);
  remote.photos = remote.photos.map(p => new File([Uint8Array.from(atob(p.data), c => c.charCodeAt(0))],p.name,{type:p.type}));
  remote.cloud = remote.updated;
  return remote;
}
function retryPending() {
  return records.filter(item => item.pending).reduce((previous,item) => previous.then(() => sendToOffice(item)),Promise.resolve());
}
function renderThumbnails(files, target, urls, removeFile) {
  clearUrls(urls);
  target.replaceChildren();
  files.forEach(file => {
    const thumb = element("figure", undefined, "thumb");
    const remove = element("button", "×");
    remove.type = "button";
    remove.setAttribute("aria-label", file.name + " fotoğrafını çıkar");
    remove.onclick = () => removeFile(file);
    thumb.append(image(file, urls), remove);
    target.append(thumb);
  });
}
function setPreview() {
  renderThumbnails(photos, $("photos-preview"), previewUrls, file => {
    photos = photos.filter(photo => photo !== file);
    setPreview();
  });
}
function attach(input) {
  let warning = "";
  let total = photos.reduce((sum, file) => sum + file.size, 0);
  for (const file of input.files) {
    if (photos.some(old => old.name === file.name && old.size === file.size && old.lastModified === file.lastModified)) continue;
    if (photos.length >= photoLimit) {
      warning = `Bu kayıtta en fazla ${photoLimit} fotoğraf olabilir.`;
      break;
    }
    if ((file.type && !file.type.startsWith("image/")) || file.size > photoSizeMb * megabyte) {
      warning ||= `Yalnızca fotoğraf ekleyebilirsiniz. Fotoğraf başına sınır ${photoSizeMb} MB.`;
      continue;
    }
    if (total + file.size > photoBudgetMb * megabyte) {
      warning ||= totalPhotoError;
      continue;
    }
    photos.push(file);
    total += file.size;
  }
  input.value = "";
  setPreview();
  notify(warning, Boolean(warning));
}
$("photos").onchange = event => attach(event.target);
$("camera").onchange = event => attach(event.target);

function updateCameraControls() {
  $("camera-count").textContent = photos.length + " / " + photoLimit + " fotoğraf";
  shutter.disabled = !cameraSession?.stream || cameraSession.capturing || cameraVideo.readyState < 2
    || !cameraVideo.videoWidth || photos.length >= photoLimit;
  cameraDone.disabled = Boolean(cameraSession?.capturing);
}
function setCameraThumbnails() {
  renderThumbnails(cameraSession?.captured || [], $("camera-thumbnails"), cameraUrls, file => {
    if (!cameraSession) return;
    cameraSession.captured = cameraSession.captured.filter(photo => photo !== file);
    photos = photos.filter(photo => photo !== file);
    $("camera-status").textContent = "";
    setCameraThumbnails();
    updateCameraControls();
  });
}
function stopStream(stream) {
  stream?.getTracks().forEach(track => track.stop());
}
function stopCamera() {
  const session = cameraSession;
  cameraSession = null;
  stopStream(session?.stream);
  cameraVideo.srcObject = null;
  clearUrls(cameraUrls);
  $("camera-thumbnails").replaceChildren();
  setPreview();
}
function cameraUnavailable(session, message) {
  if (cameraSession !== session) return;
  stopStream(session.stream);
  session.stream = null;
  cameraVideo.srcObject = null;
  $("camera-status").textContent = message;
  $("camera-fallback").hidden = false;
  updateCameraControls();
}
async function openCamera() {
  if (cameraView.open) return;
  if (photos.length >= photoLimit) {
    notify(`Bu kayıtta en fazla ${photoLimit} fotoğraf olabilir.`, true);
    return;
  }
  if (cameraSession) stopCamera();
  const session = {stream:null, captured:[], capturing:false};
  cameraSession = session;
  $("camera-fallback").hidden = true;
  $("camera-status").textContent = "Kamera açılıyor…";
  updateCameraControls();
  cameraView.showModal();
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("Canlı kamera kullanılamıyor");
    const stream = await navigator.mediaDevices.getUserMedia({
      audio:false, video:{facingMode:{ideal:"environment"}, width:{ideal:1920}, height:{ideal:1080}}
    });
    if (cameraSession !== session || !cameraView.open) {
      stopStream(stream);
      return;
    }
    session.stream = stream;
    for (const track of stream.getVideoTracks()) track.onended = () => {
      cameraUnavailable(session, "Kamera bağlantısı kesildi.");
    };
    cameraVideo.srcObject = stream;
    await cameraVideo.play();
    if (cameraSession !== session) return;
    $("camera-status").textContent = "";
    updateCameraControls();
  } catch (error) {
    cameraUnavailable(session, error.name === "NotAllowedError"
      ? "Seri çekim için tarayıcıdan kamera izni verin."
      : "Canlı kamera açılamadı.");
  }
}
shutter.onclick = async () => {
  const session = cameraSession;
  if (!session || shutter.disabled) return;
  session.capturing = true;
  updateCameraControls();
  try {
    const canvas = element("canvas");
    canvas.width = cameraVideo.videoWidth;
    canvas.height = cameraVideo.videoHeight;
    canvas.getContext("2d").drawImage(cameraVideo, 0, 0);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.92));
    if (cameraSession !== session || !cameraView.open) return;
    if (!blob) throw new Error("Kamera karesi okunamadı");
    if (blob.size > photoSizeMb * megabyte) {
      $("camera-status").textContent = `Fotoğraf başına sınır ${photoSizeMb} MB.`;
      return;
    }
    if (photos.reduce((sum, file) => sum + file.size, blob.size) > photoBudgetMb * megabyte) {
      $("camera-status").textContent = totalPhotoError;
      return;
    }
    const extension = blob.type === "image/jpeg" ? "jpg" : "png";
    const file = new File([blob], "saha-" + crypto.randomUUID() + "." + extension, {type:blob.type});
    photos.push(file);
    session.captured.push(file);
    setCameraThumbnails();
    $("camera-status").textContent = photos.length === photoLimit ? `${photoLimit} fotoğraf eklendi. Bitti’ye dokunun.` : "";
  } catch {
    if (cameraSession === session) $("camera-status").textContent = "Fotoğraf kaydedilemedi. Tekrar deneyin.";
  } finally {
    session.capturing = false;
    if (cameraSession === session) updateCameraControls();
  }
};
$("open-camera").onclick = openCamera;
cameraVideo.onloadeddata = updateCameraControls;
cameraDone.onclick = () => cameraView.close();
cameraView.oncancel = event => { if (cameraSession?.capturing) event.preventDefault(); };
cameraView.onclose = () => { if (!cameraView.open) stopCamera(); };
$("camera-fallback").onclick = () => { cameraView.close(); $("camera").click(); };
window.addEventListener("pagehide", () => { if (cameraView.open) cameraView.close(); stopCamera(); });

$("kind").onchange = () => { $("note").required = $("kind").value === "Aykırılık"; };
$("today").textContent = formatDate.format(new Date());
const submitLabel = driveMode ? "Drive’a gönder" : "Ofis kuyruğuna gönder";
const searchJobs = driveMode ? setupJobSearch() : null;

function setupJobSearch() {
  const picker = $("job-picker"), input = $("job-search"), results = $("job-results"), status = $("job-search-status");
  const job = $("job");
  const normalize = text => text.toLocaleLowerCase("tr").normalize("NFD").replace(/\p{M}/gu, "").replace(/ı/g, "i");
  let matches = [], active = -1;

  function close() {
    results.hidden = true;
    status.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    active = -1;
  }

  function select(id) {
    if (id && !work.has(id)) {
      work.set(id, id);
      const option = element("option", id);
      option.value = id;
      job.append(option);
    }
    job.value = id;
    input.value = work.get(id) || "";
    input.setCustomValidity("");
    close();
  }

  function highlight(index) {
    active = (index + matches.length) % matches.length;
    const options = [...results.querySelectorAll('[role="option"]')];
    options.forEach((option, i) => option.setAttribute("aria-selected", String(i === active)));
    input.setAttribute("aria-activedescendant", options[active].id);
    options[active].scrollIntoView({block:"nearest"});
  }

  function refresh() {
    close();
    results.replaceChildren();
    const terms = normalize(input.value).trim().split(/\s+/).filter(Boolean);
    matches = terms.length ? [...work].filter(([id, label]) => {
      const haystack = normalize(label + " " + id);
      return terms.every(term => haystack.includes(term));
    }).slice(0, 12) : [];
    if (!terms.length || !matches.length) {
      status.textContent = terms.length ? "Aramaya uygun iş bulunamadı." : "İş adı veya YİBF numarası yazın.";
      status.hidden = false;
      return;
    }
    matches.forEach(([id, label], i) => {
      const item = element("li");
      const option = element("button", label);
      option.type = "button";
      option.tabIndex = -1;
      option.id = "job-match-" + i;
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", "false");
      option.onmousedown = event => event.preventDefault();
      option.onclick = () => { select(id); input.blur(); };
      item.setAttribute("role", "presentation");
      item.append(option);
      results.append(item);
    });
    results.hidden = false;
    input.setAttribute("aria-expanded", "true");
  }

  input.onfocus = () => { if (!job.value) refresh(); };
  input.oninput = () => {
    job.value = "";
    input.setCustomValidity(input.value ? "Arama sonuçlarından bir iş seçin." : "");
    refresh();
  };
  picker.onfocusout = event => { if (!picker.contains(event.relatedTarget)) close(); };
  input.onkeydown = event => {
    if (event.key === "Escape") { close(); return; }
    if (results.hidden) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      highlight(event.key === "ArrowDown" ? active+1 : active < 0 ? matches.length-1 : active-1);
    }
    if (event.key === "Enter" && (active >= 0 || matches.length === 1)) {
      event.preventDefault();
      select(matches[Math.max(active, 0)][0]);
    }
  };
  return {select, refreshCurrent() { if (document.activeElement === input && !job.value) refresh(); }};
}

if (driveMode) {
  $("submit").textContent = submitLabel;
  $("queue-heading").textContent = "Bu cihazdaki kayıtlar";
  const connect = $("drive-connect");
  $("drive-panel").hidden = false;
  connect.hidden = !hasDriveLogin;
  if (!hasDriveLogin) $("drive-status").textContent = "Google Drive bağlantısı kurulum bekliyor.";
  connect.onclick = async () => {
    connect.disabled = true;
    try { await (await drive).connect(); await retryPending(); }
    catch (error) { notify(error.message, true); }
    finally { connect.disabled = false; }
  };
  const insertJob = (id, name) => {
    work.set(id, name);
    for (const select of [$("job"), $("filter")]) {
      const option = [...select.options].find(item => item.value === id) || element("option");
      option.value = id;
      option.textContent = name;
      if (!option.parentNode) select.append(option);
    }
  };
  const params = new URLSearchParams(location.search);
  const firm = params.get("firma"), yibf = params.get("yibf");
  const initial = /^(GR|ARSAL)$/.test(firm) && /^[0-9]{1,16}$/.test(yibf) ? firm+"-"+yibf : "";
  if (initial) {
    insertJob(initial, firm+" · YİBF "+yibf);
    searchJobs.select(initial);
  }
  fetch("../data.json").then(response => response.json()).then(data => {
    if (!Array.isArray(data.santiyeler)) return;
    const byName = new Intl.Collator("tr", {numeric:true});
    for (const site of [...data.santiyeler].sort((a,b) => byName.compare(a.ad,b.ad))) {
      const name = String(site.firma || "").toUpperCase();
      const code = name.includes("ARSAL") ? "ARSAL" : name.includes("GR") ? "GR" : "";
      if (code && /^[0-9]{1,16}$/.test(site.id)) insertJob(code+"-"+site.id, code+" · "+(site.ad||site.id)+" · YİBF "+site.id);
    }
    if (initial && $("job").value === initial) searchJobs.select(initial);
    searchJobs.refreshCurrent();
  }).catch(() => {});
}
for (const [id, name] of work) {
  if (driveMode) break;
  const option = element("option", name);
  option.value = id;
  $("filter").append(option);
}
function view(name) {
  $("record").hidden = name !== "record";
  queue.hidden = name !== "queue";
  for (const button of document.querySelectorAll("[data-view]")) {
    if (button.dataset.view === name) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  if (name === "queue") { renderQueue(); refreshOffice(); }
}
document.querySelectorAll("[data-view]").forEach(b => b.onclick = () => { notify(""); view(b.dataset.view); });

function showQueueCount() {
  $("count").textContent = queueRecords().length;
  $("report").disabled = selected.size === 0;
}
function resetDraft() {
  editId = null;
  photos = [];
  $("note").value = "";
  $("form-heading").textContent = "Yeni kontrol maddesi";
  $("submit").textContent = submitLabel;
  setPreview();
}
async function deletePreparedRecord(item) {
  if (item.cloud || syncing.has(item.id) || deleting.has(item.id) || !records.includes(item)) return;
  const locationNote = item.driveId ? "\n\nKayıt daha önce Drive’a ulaştıysa Drive kuyruğundaki kopyası kalır." : "";
  if (!window.confirm("Bu cihazdaki kayıt, notu ve fotoğrafları silinsin mi?" + locationNote)) return;
  deleting.add(item.id);
  if (!queue.hidden) renderQueue();
  try {
    await useDatabase("readwrite", store => store.delete(item.id));
    records = records.filter(record => record.id !== item.id);
    selected.delete(item.id);
    if (editId === item.id) resetDraft();
    notify("Kayıt bu cihazdan silindi.");
  } catch {
    notify("Kayıt silinemedi. Tekrar deneyebilirsiniz.", true);
  } finally {
    deleting.delete(item.id);
    if (!queue.hidden) renderQueue(); else showQueueCount();
  }
}
function renderQueue() {
  clearUrls(queueUrls);
  const list = $("records");
  list.replaceChildren();
  const entries = queueRecords().filter(item => !$("filter").value || item.job === $("filter").value);
  if (!entries.length) list.append(element("p", "Görüntülenecek kontrol kaydı yok.", "empty card"));
  for (const item of entries) {
    const entry = element("article", undefined, "entry");
    const select = element("label");
    const checkbox = element("input");
    checkbox.type = "checkbox";
    checkbox.checked = selected.has(item.id);
    checkbox.onchange = () => {
      if (checkbox.checked) selected.add(item.id); else selected.delete(item.id);
      showQueueCount();
    };
    select.append(checkbox, element("span", work.get(item.job) || item.job));
    const count = item.photos?.length ?? item.count ?? 0;
    const status = item.photos && !item.cloud ? "Bu cihazda" : "Ofise ulaştı";
    entry.append(select, element("p", [item.floor,item.task,item.kind,count ? count + " fotoğraf" : "",status].filter(Boolean).join(" · "), "meta"),
      element("p", item.note || "Fotoğraf arşivi", "note"));
    if (item.photos?.length) {
      const thumbnails = element("div", undefined, "photos");
      for (const file of item.photos.slice(0, 3)) thumbnails.append(image(file, queueUrls));
      entry.append(thumbnails);
    }
    const edit = element("button", "Düzenle", "neutral");
    edit.type = "button";
    edit.disabled = deleting.has(item.id) || (driveMode && syncing.has(item.id));
    edit.onclick = async () => {
      edit.disabled = true;
      try {
        const full = await fullRecord(item);
        editId = full.id;
        for (const key of ["job","floor","task","kind","note"]) $(key).value = full[key];
        searchJobs?.select(full.job);
        $("note").required = full.kind === "Aykırılık";
        photos = [...full.photos];
        $("form-heading").textContent = "Kontrol maddesini düzenle";
        $("submit").textContent = "Değişiklikleri kaydet";
        setPreview(); view("record"); window.scrollTo(0,0);
      } catch { notify("Kontrol maddesi açılamadı.", true); }
      finally { edit.disabled = false; }
    };
    const actions = element("div", undefined, "dialog-actions");
    if (!driveMode || !item.driveId) actions.append(edit);
    if (item.photos && !item.cloud && (!driveMode || hasDriveLogin)) {
      const send = element("button", item.pending ? "Yeniden gönder" : driveMode ? "Drive’a gönder" : "Ofise gönder", "neutral");
      send.type = "button";
      send.disabled = syncing.has(item.id) || deleting.has(item.id);
      send.onclick = async () => {
        if (deleting.has(item.id) || syncing.has(item.id) || !records.includes(item)) return;
        item.pending = true;
        send.disabled = true;
        try { await useDatabase("readwrite", store => store.put(item)); await sendToOffice(item); }
        catch { notify("Kayıt cihazda güncellenemedi.", true); }
        finally { send.disabled = false; }
      };
      actions.append(send);
    }
    if (driveMode && item.photos && !item.cloud) {
      const remove = element("button", "Sil", "neutral danger");
      remove.type = "button";
      remove.setAttribute("aria-label", "Bu cihazdaki kaydı sil");
      remove.disabled = syncing.has(item.id) || deleting.has(item.id);
      remove.onclick = () => deletePreparedRecord(item);
      actions.append(remove);
    }
    actions.append(element("p", formatStamp.format(new Date(item.date)), "fine"));
    entry.append(actions);
    list.append(entry);
  }
  showQueueCount();
}
$("filter").onchange = () => { selected.clear(); renderQueue(); };
form.onsubmit = async event => {
  event.preventDefault();
  const item = Object.fromEntries(new FormData(form));
  item.note = item.note.trim();
  item.floor = item.floor.trim();
  if (driveMode && !/^(GR|ARSAL)-[0-9]{1,16}$/.test(item.job)) {
    notify("Arama sonuçlarından bir iş seçin.", true); return;
  }
  if (!item.floor) {
    notify("Kat bilgisini yazın.", true); $("floor").focus(); return;
  }
  if (item.kind === "Aykırılık" && !item.note) {
    notify("Aykırılık için bir kontrol notu yazın.", true); $("note").focus(); return;
  }
  if (!item.note && !photos.length) {
    notify("Bir kontrol notu yazın veya fotoğraf ekleyin.", true); $("note").focus(); return;
  }
  const previous = queueRecords().find(record => record.id === editId);
  Object.assign(item, {id:editId || crypto.randomUUID(), date:previous?.date || new Date().toISOString(), photos:[...photos], pending:true});
  $("submit").disabled = true;
  try {
    await useDatabase("readwrite", store => store.put(item));
    records = [item, ...records.filter(old => old.id !== item.id)];
    const wasEdit = Boolean(editId);
    resetDraft(); showQueueCount();
    if (wasEdit || driveMode) view("queue");
    if (driveMode && !(await drive).ready()) {
      notify(hasDriveLogin ? "Kayıt saklandı. Göndermek için Google Drive’a bağlanın."
        : "Kayıt kuyrukta. Google Drive bağlantısı açıldığında gönderilebilir.");
      return;
    }
    notify("Kayıt cihazda saklandı. Ofis kuyruğuna gönderiliyor…");
    await sendToOffice(item);
  } catch { notify("Kayıt tarayıcıya yazılamadı. Fotoğraflar ekranda duruyor, yeniden deneyebilirsiniz.", true); }
  finally { $("submit").disabled = false; }
};
$("report").onclick = async () => {
  let items = queueRecords().filter(item => selected.has(item.id));
  if (!items.length) return;
  if (new Set(items.map(item => item.job)).size !== 1) {
    notify("Kontrol listesi için aynı işe ait maddeleri seçin.", true);
    return;
  }
  notify("");
  $("report").disabled = true;
  try {
    items = await Promise.all(items.map(fullRecord));
  } catch {
    notify("Kontrol listesi için kayıtlar indirilemedi.", true);
    return;
  } finally { showQueueCount(); }
  clearUrls(reportUrls);
  const body = $("detail-content");
  body.replaceChildren(element("h3", work.get(items[0].job) || items[0].job), element("p", formatDate.format(new Date()), "report-meta"));
  items.forEach((item, index) => {
    const section = element("section", undefined, "report-item");
    section.append(element("strong", (index+1) + ". " + [item.floor,item.task,item.kind].join(" · ")));
    if (item.note) section.append(element("p", item.note));
    for (const file of item.photos) section.append(image(file, reportUrls));
    body.append(section);
  });
  report.showModal();
};
$("close").onclick = () => report.close();
$("print").onclick = () => window.print();
report.onclose = () => clearUrls(reportUrls);
useDatabase("readonly", store => store.getAll()).then(data => {
  records = data.sort((a,b) => b.date.localeCompare(a.date));
  showQueueCount();
  refreshOffice();
  if (navigator.onLine && !driveMode) retryPending();
}).catch(() => notify("Yerel kayıt deposu açılamadı.", true));
window.addEventListener("online", async () => {
  if (!driveMode || (await drive).ready()) retryPending();
  refreshOffice();
});
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});

