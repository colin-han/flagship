import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import { IPC, IPC_PUSH, type FlagshipApi, type Unsubscribe } from '@shared/ipc'

function subscribe<A extends unknown[]>(channel: string, cb: (...args: A) => void): Unsubscribe {
  const listener = (_e: IpcRendererEvent, ...args: unknown[]): void => cb(...(args as A))
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

const api: FlagshipApi = {
  listProjects: () => ipcRenderer.invoke(IPC.listProjects),
  createProject: (cfg, opts) => ipcRenderer.invoke(IPC.createProject, cfg, opts),
  openProject: (slug) => ipcRenderer.invoke(IPC.openProject, slug),
  getSessions: () => ipcRenderer.invoke(IPC.getSessions),
  sessionAction: (role, action) => ipcRenderer.invoke(IPC.sessionAction, role, action),
  ptySnapshot: (name) => ipcRenderer.invoke(IPC.ptySnapshot, name),
  ptyWrite: (name, data) => ipcRenderer.invoke(IPC.ptyWrite, name, data),
  ptyResize: (name, cols, rows) => ipcRenderer.invoke(IPC.ptyResize, name, cols, rows),
  listEvents: (afterSeq) => ipcRenderer.invoke(IPC.listEvents, afterSeq),
  listDiscussions: () => ipcRenderer.invoke(IPC.listDiscussions),
  listTasks: () => ipcRenderer.invoke(IPC.listTasks),
  replyDiscussion: (id, body, status) => ipcRenderer.invoke(IPC.replyDiscussion, id, body, status),
  setDiscussionStatus: (id, status) => ipcRenderer.invoke(IPC.setDiscussionStatus, id, status),
  getMemory: (role) => ipcRenderer.invoke(IPC.getMemory, role),
  saveMemory: (role, content, version) => ipcRenderer.invoke(IPC.saveMemory, role, content, version),
  resendInput: (inputSeq) => ipcRenderer.invoke(IPC.resendInput, inputSeq),
  sendUserInput: (text, attachments) => ipcRenderer.invoke(IPC.sendUserInput, text, attachments),
  saveAttachment: (data, mime) => ipcRenderer.invoke(IPC.saveAttachment, data, mime),
  readAttachment: (path) => ipcRenderer.invoke(IPC.readAttachment, path),
  pathForFile: (file) => webUtils.getPathForFile(file),
  pickDirectory: () => ipcRenderer.invoke(IPC.pickDirectory),
  defaultSessions: () => ipcRenderer.invoke(IPC.defaultSessions),
  defaultWorktreeRoot: (repo) => ipcRenderer.invoke(IPC.defaultWorktreeRoot, repo),
  listAppErrors: () => ipcRenderer.invoke(IPC.listAppErrors),
  getCurrentProject: () => ipcRenderer.invoke(IPC.getCurrentProject),
  getLoadingState: () => ipcRenderer.invoke(IPC.getLoadingState),
  retryLoading: () => ipcRenderer.invoke(IPC.retryLoading),
  dismissLoading: () => ipcRenderer.invoke(IPC.dismissLoading),
  openLogs: () => ipcRenderer.invoke(IPC.openLogs),
  onLoadingStage: (cb) => subscribe(IPC_PUSH.loadingStage, cb),
  addWorker: (input) => ipcRenderer.invoke(IPC.addWorker, input),
  updateSession: (role, patch) => ipcRenderer.invoke(IPC.updateSession, role, patch),
  removeWorker: (role) => ipcRenderer.invoke(IPC.removeWorker, role),
  rerunWorktreeSetup: (role) => ipcRenderer.invoke(IPC.rerunWorktreeSetup, role),
  updateProjectSettings: (patch) => ipcRenderer.invoke(IPC.updateProjectSettings, patch),
  restartAllSessions: () => ipcRenderer.invoke(IPC.restartAllSessions),
  restartSessions: (opts) => ipcRenderer.invoke(IPC.restartSessions, opts),
  getLoginState: () => ipcRenderer.invoke(IPC.getLoginState),
  loginAction: (action) => ipcRenderer.invoke(IPC.loginAction, action),
  listEnvProfiles: () => ipcRenderer.invoke(IPC.listEnvProfiles),
  getUpdateStatus: () => ipcRenderer.invoke(IPC.getUpdateStatus),
  installUpdate: () => ipcRenderer.invoke(IPC.installUpdate),
  relaunchApp: () => ipcRenderer.invoke(IPC.relaunchApp),
  dismissUpdateNotice: () => ipcRenderer.invoke(IPC.dismissUpdateNotice),
  reportRestartBlocked: (blocked) => ipcRenderer.invoke(IPC.reportRestartBlocked, blocked),
  getReleaseStatus: () => ipcRenderer.invoke(IPC.getReleaseStatus),
  listUnreleased: () => ipcRenderer.invoke(IPC.listUnreleased),
  startRelease: (level) => ipcRenderer.invoke(IPC.startRelease, level),
  dismissRelease: () => ipcRenderer.invoke(IPC.dismissRelease),
  onReleaseStatus: (cb) => subscribe(IPC_PUSH.releaseStatus, cb),
  onSettingsChanged: (cb) => subscribe(IPC_PUSH.settingsChanged, cb),
  onStopping: (cb) => subscribe(IPC_PUSH.stopping, cb),
  onRestartProgress: (cb) => subscribe(IPC_PUSH.restartProgress, cb),
  onLoginState: (cb) => subscribe(IPC_PUSH.loginState, cb),
  onOpenRestartDialog: (cb) => subscribe(IPC_PUSH.openRestartDialog, cb),
  onRestartGate: (cb) => subscribe(IPC_PUSH.restartGate, cb),
  getRestartGate: () => ipcRenderer.invoke(IPC.getRestartGate),
  onOpenSettings: (cb) => subscribe(IPC_PUSH.openSettings, cb),
  getSettings: () => ipcRenderer.invoke(IPC.getSettings),
  updateSettings: (patch) => ipcRenderer.invoke(IPC.updateSettings, patch),
  getPendingDetail: () => ipcRenderer.invoke(IPC.getPendingDetail),
  onOpenDetail: (cb) => subscribe(IPC_PUSH.openDetail, cb),
  onUpdateStatus: (cb) => subscribe(IPC_PUSH.updateStatus, cb),
  onProjectChanged: (cb) => subscribe(IPC_PUSH.projectChanged, cb),
  onSessions: (cb) => subscribe(IPC_PUSH.sessions, cb),
  onEvent: (cb) => subscribe(IPC_PUSH.event, cb),
  onPtyData: (cb) => subscribe(IPC_PUSH.ptyData, cb),
  onBoardChanged: (cb) => subscribe(IPC_PUSH.boardChanged, cb),
  onAppError: (cb) => subscribe(IPC_PUSH.appError, cb)
}

contextBridge.exposeInMainWorld('flagship', api)
