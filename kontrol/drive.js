const FOLDER = "application/vnd.google-apps.folder";
const FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const DRIVE = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const CHUNK_SIZE = 8 * 1024 * 1024;
const IMAGE_TYPES = {jpg:"jpeg", jpeg:"jpeg", png:"png", gif:"gif", webp:"webp", heic:"heic", heif:"heif", avif:"avif"};

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const tag = document.createElement("script");
    tag.src = src;
    tag.onload = resolve;
    tag.onerror = () => reject(new Error("Google bağlantısı yüklenemedi."));
    document.head.append(tag);
  });
}

export function driveQueue(config, setStatus) {
  let access = "", expires = 0, folder = null, scripts;
  const folders = new Map();
  const sessions = new Map();

  function prepare() {
    scripts ||= Promise.all([
      loadScript("https://accounts.google.com/gsi/client"),
      loadScript("https://apis.google.com/js/api.js").then(() => new Promise((resolve,reject) => {
        const error = () => reject(new Error("Drive klasör seçici yüklenemedi."));
        gapi.load("picker", {callback:resolve, onerror:error, timeout:10000, ontimeout:error});
      }))
    ]).catch(error => { scripts = null; throw error; });
    return scripts;
  }
  if (config.clientId && config.projectNumber && config.apiKey) prepare().catch(() => {});

  async function call(url, params = {}, options = {}) {
    if (!access || Date.now() >= expires) throw new Error("Göndermek için Google Drive’a bağlanın.");
    const response = await fetch(url + "?" + new URLSearchParams(params), {
      ...options, headers:{...options.headers, Authorization:"Bearer " + access}
    });
    if (response.status === 401) { access = ""; folder = null; setStatus(""); }
    if (response.status === 409) return null;
    if (!response.ok) throw new Error("Drive işlemi tamamlanamadı (" + response.status + ").");
    return response.json();
  }

  async function connect() {
    if (!config.clientId || !config.projectNumber || !config.apiKey)
      throw new Error("Google bağlantısı için uygulama ayarları tamamlanmayı bekliyor.");
    await prepare();
    access = "";
    folder = null;
    folders.clear();
    sessions.clear();
    setStatus("");
    const token = await new Promise((resolve, reject) => google.accounts.oauth2.initTokenClient({
      client_id:config.clientId, scope:FILE_SCOPE, callback:resolve,
      error_callback:() => reject(new Error("Google hesap seçimi tamamlanamadı."))
    }).requestAccessToken({prompt:"select_account"}));
    if (!token.access_token) throw new Error("Google Drive izni alınamadı.");
    access = token.access_token;
    expires = Date.now() + (Number(token.expires_in) - 30) * 1000;
    const id = await new Promise((resolve, reject) => {
      const view = new google.picker.DocsView(google.picker.ViewId.FOLDERS)
        .setIncludeFolders(true).setSelectFolderEnabled(true);
      new google.picker.PickerBuilder().addView(view).setOAuthToken(access)
        .setDeveloperKey(config.apiKey).setAppId(config.projectNumber).setLocale("tr")
        .setCallback(result => {
          if (result.action === google.picker.Action.PICKED) resolve(result.docs[0].id);
          if (result.action === google.picker.Action.CANCEL) reject(new Error("Klasör seçilmedi."));
        }).build().setVisible(true);
    });
    const info = await call(DRIVE+"/files/"+encodeURIComponent(id), {fields:"id,name,parents,mimeType,capabilities(canAddChildren)"});
    if (info.mimeType !== FOLDER || !info.capabilities?.canAddChildren ||
        (info.id !== config.rootFolderId && !info.parents?.includes(config.rootFolderId)))
      throw new Error("Saha Kontrolü klasörünü veya size ayrılan klasörü seçin.");
    folder = info;
    setStatus(info.name);
  }

  async function jobFolder(job) {
    if (folders.has(job)) return folders.get(job);
    const q = "'" + folder.id + "' in parents and trashed = false and mimeType = '" + FOLDER + "' and name = '" + job + "'";
    const result = await call(DRIVE+"/files", {q, fields:"files(id)", pageSize:100});
    const current = result.files[0] || await call(DRIVE+"/files", {fields:"id"}, {
      method:"POST", headers:{"Content-Type":"application/json"},
      body:JSON.stringify({name:job, mimeType:FOLDER, parents:[folder.id]})
    });
    folders.set(job, current.id);
    return current.id;
  }

  async function send(record, rememberId) {
    if (!folder || !access || Date.now() >= expires) throw new Error("Göndermek için Google Drive’a bağlanın.");
    if (!/^(GR|ARSAL)-[0-9]{1,16}$/.test(record.job)) throw new Error("Geçerli bir YİBF numarası seçin.");
    if (record.driveFolder && record.driveFolder !== folder.id) throw new Error("Kaydı ilk gönderdiğiniz Drive klasörünü seçin.");
    const file = makeDrivePackage(record);
    const {job} = record;
    if (!record.driveId) {
      const result = await call(DRIVE+"/files/generateIds", {count:1, space:"drive"});
      await rememberId({driveId:result.ids[0], driveFolder:folder.id});
    }
    const parent = await jobFolder(job);
    const metadata = {id:record.driveId, name:file.name, mimeType:file.type, parents:[parent]};
    let session = sessions.get(record.driveId), offset = 0;
    if (session) {
      const status = await uploadChunk(session, file.size, 0, 0);
      if (status.ok) {
        sessions.delete(record.driveId);
        return {updated:(await status.json()).modifiedTime};
      }
      if (status.status === 308) offset = confirmedOffset(status, file.size);
      else if (status.status === 404) {
        sessions.delete(record.driveId);
        session = null;
      } else throw new Error("Drive yüklemesi kaldığı yerden sorgulanamadı.");
    }
    if (!session) {
      const started = await fetch(UPLOAD+"/files?uploadType=resumable&fields=id,modifiedTime", {
        method:"POST", headers:{Authorization:"Bearer " + access, "Content-Type":"application/json; charset=UTF-8",
          "X-Upload-Content-Type":file.type, "X-Upload-Content-Length":String(file.size)}, body:JSON.stringify(metadata)
      });
      if (started.status === 409) {
        const existing = await call(DRIVE+"/files/"+encodeURIComponent(record.driveId), {fields:"id,name,parents,size,modifiedTime,trashed"});
        if (!existing || ![metadata.name, "saha-"+record.id+".json"].includes(existing.name) || existing.trashed || !existing.parents?.includes(parent)
            || (existing.name === metadata.name && Number(existing.size) !== file.size))
          throw new Error("Drive’daki önceki gönderim doğrulanamadı.");
        return {updated:existing.modifiedTime};
      }
      if (!started.ok) throw new Error("Drive yüklemesi başlatılamadı ("+started.status+").");
      const location = started.headers.get("Location");
      if (!location || !/^https:\/\/(www|upload)\.googleapis\.com\//.test(location))
        throw new Error("Drive yükleme oturumu alınamadı.");
      session = location;
      sessions.set(record.driveId, session);
    }
    while (offset < file.size) {
      const end = Math.min(offset + CHUNK_SIZE, file.size);
      const response = await uploadChunk(session, file.size, offset, end, file.slice(offset,end));
      if (response.ok) {
        sessions.delete(record.driveId);
        return {updated:(await response.json()).modifiedTime};
      }
      if (response.status !== 308) {
        if (response.status >= 400 && response.status < 500 && ![401,429].includes(response.status)) sessions.delete(record.driveId);
        throw new Error("Drive yüklemesi durdu ("+response.status+"). Yeniden gönderebilirsiniz.");
      }
      const received = confirmedOffset(response, file.size);
      if (received <= offset) throw new Error("Drive yüklemesi ilerlemedi. Yeniden gönderebilirsiniz.");
      offset = received;
    }
    throw new Error("Drive yüklemesinin tamamlandığı doğrulanamadı.");
  }

  function uploadChunk(session, total, start, end, body) {
    return fetch(session, {method:"PUT", headers:{"Content-Range":body ? `bytes ${start}-${end-1}/${total}` : `bytes */${total}`}, body});
  }

  function confirmedOffset(result, size) {
    const range = /^bytes=0-(\d+)$/.exec(result.headers.get("Range") || "");
    const offset = range ? Number(range[1]) + 1 : 0;
    if (!Number.isSafeInteger(offset) || offset > size) throw new Error("Drive yükleme konumu doğrulanamadı.");
    return offset;
  }

  return {connect, send, ready:() => Boolean(folder && access && Date.now() < expires)};
}

export function makeDrivePackage({id, job, floor, task, kind, note, date, photos}) {
  if (photos.length > 30) throw new Error("Bir kayıtta en fazla 30 fotoğraf olabilir.");
  if (photos.reduce((sum,file) => sum + file.size,0) > 500 * 1024 * 1024)
    throw new Error("Fotoğrafların toplamı 500 MB’ı geçmemeli.");
  const descriptors = photos.map(file => {
    const ext = file.name.split(".").pop()?.toLowerCase();
    const type = file.type || "image/" + IMAGE_TYPES[ext];
    if (!/^image\/(jpeg|png|gif|webp|heic|heif|avif)$/.test(type) || !file.size || file.size > 50 * 1024 * 1024)
      throw new Error("Fotoğraf biçimi geçersiz veya dosya 50 MB’ı aşıyor.");
    return {name:file.name.slice(0,160),type,size:file.size};
  });
  const header = new TextEncoder().encode(JSON.stringify({version:2,id,job,floor,task,kind,note,date,photos:descriptors}));
  const length = new DataView(new ArrayBuffer(4));
  length.setUint32(0,header.length);
  return new File(["YDS-SAHA-2\n",length.buffer,header,...photos],"saha-"+id+".saha",{type:"application/octet-stream"});
}
