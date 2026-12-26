const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("pillBridge", {
  setExpanded: (open) => ipcRenderer.send("pill:set-expanded", Boolean(open)),
  onToggleVoice: (cb) => ipcRenderer.on("pill:toggle-voice", () => cb()),
});
