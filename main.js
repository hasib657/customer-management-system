// Electron desktop window: starts the local server and opens the dashboard.
const { app, BrowserWindow, shell } = require('electron');
const path = require('path');

// keep data in the user's app-data folder when running as a desktop app
process.env.DATA_DIR = process.env.DATA_DIR || path.join(app.getPath('userData'), 'data');

let win;

async function createWindow() {
  const { start, PORT } = require('./src/server');
  await start();
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    title: 'Customer Management System',
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  win.loadURL(`http://127.0.0.1:${PORT}`);
  // open outside links in the normal browser
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(createWindow);
  app.on('window-all-closed', () => app.quit());
}
