const { contextBridge, ipcRenderer } = require('electron');

const on = ch => cb => { const f = (e, d) => cb(d); ipcRenderer.on(ch, f); return () => ipcRenderer.removeListener(ch, f); };

contextBridge.exposeInMainWorld('sv', {
  init: () => ipcRenderer.invoke('init'),
  setCfg: p => ipcRenderer.invoke('cfg:set', p),
  sources: () => ipcRenderer.invoke('sources'),
  refreshTvs: () => ipcRenderer.invoke('tvs'),
  addTv: ip => ipcRenderer.invoke('tv:add', ip),
  forgetTv: ip => ipcRenderer.invoke('tv:forget', ip),
  pick: p => ipcRenderer.invoke('cast:pick', p),
  connect: id => ipcRenderer.invoke('sig:connect', id),
  sigSend: m => ipcRenderer.send('sig:send', m),
  sigClose: () => ipcRenderer.send('sig:close'),
  casting: s => ipcRenderer.send('casting', s),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  open: url => ipcRenderer.send('open', url),
  input: m => ipcRenderer.send('input', m),
  updateTv: id => ipcRenderer.invoke('tv:update', id),
  onTvUpdate: on('tvupd'),
  helper: () => ipcRenderer.invoke('helper'),
  restartHelper: () => ipcRenderer.invoke('helper:restart'),
  installDriver: () => ipcRenderer.invoke('vigem:install'),
  onHelper: on('helper'),
  onRumble: on('rumble'),
  onTvs: on('tvs'),
  onSig: on('sig'),
  onSigClosed: on('sig:closed'),
  onStopRequest: on('cast:stop-request'),
  onUpdate: on('update'),
});
