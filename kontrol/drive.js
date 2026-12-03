const FOLDER = "application/vnd.google-apps.folder";
const FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const DRIVE = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";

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
    scripts ||= Promise.all([
      loadScript("https://accounts.google.com/gsi/client"),
      loadScript("https://apis.google.com/js/api.js").then(() => new Promise(resolve => gapi.load("picker", resolve)))
    ]).catch(error => { scripts = null; throw error; });
    await scripts;
    access = "";
    folder = null;
    folders.clear();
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
    const {id, job, floor, task, kind, note, date, photos} = record;
    if (!record.driveId) {
      const result = await call(DRIVE+"/files/generateIds", {count:1, space:"drive"});
      await rememberId({driveId:result.ids[0], driveFolder:folder.id});
    }
    const parent = await jobFolder(job);
    const boundary = "yds_" + crypto.randomUUID();
    const metadata = {id:record.driveId, name:"saha-"+id+".json", mimeType:"application/json", parents:[parent]};
    const body = new Blob([
      "--"+boundary+"\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n", JSON.stringify(metadata),
      "\r\n--"+boundary+"\r\nContent-Type: application/json\r\n\r\n", drivePackage({id,job,floor,task,kind,note,date,photos}),
      "\r\n--"+boundary+"--\r\n"
    ]);
    const uploaded = await call(UPLOAD+"/files", {uploadType:"multipart", fields:"id,modifiedTime"}, {
      method:"POST", headers:{"Content-Type":"multipart/related; boundary="+boundary}, body
    });
    if (uploaded) return {updated:uploaded.modifiedTime};
    const existing = await call(DRIVE+"/files/"+encodeURIComponent(record.driveId), {fields:"id,name,parents,modifiedTime,trashed"});
    if (!existing || existing.name !== metadata.name || existing.trashed || !existing.parents.includes(parent))
      throw new Error("Drive’daki önceki gönderim doğrulanamadı.");
    return {updated:existing.modifiedTime};
  }

  return {connect, send, ready:() => Boolean(folder && access && Date.now() < expires)};
}

export function drivePackage({id, job, floor, task, kind, note, date, photos}) {
  return JSON.stringify({version:1,id,job,floor,task,kind,note,date,photos});
}
