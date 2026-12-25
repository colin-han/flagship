// 只用 Electron 自带的 Chromium 打开本地页面的宿主：一个隐藏的小窗口，不启动 Flagship。
// 这样 e2e 不依赖单独下载的 Playwright 浏览器；窗口不显示、不抢焦点、Dock 隐藏，不打扰电脑上的其他操作。
const { app, BrowserWindow } = require('electron')

app.dock?.hide()
app.whenReady().then(() => {
  const win = new BrowserWindow({
    show: false,
    paintWhenInitiallyHidden: true,
    width: 412,
    height: 915,
    useContentSize: true,
    webPreferences: { backgroundThrottling: false }
  })
  void win.loadURL('about:blank')
})
app.on('window-all-closed', () => app.quit())
