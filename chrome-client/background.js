import { BrowserController, ALARM } from "./controller.js";

const controller = new BrowserController(chrome);
controller.initialize().catch(() => {});

chrome.runtime.onInstalled.addListener(() => { controller.initialize().catch(() => {}); });
chrome.runtime.onStartup.addListener(() => { controller.restart().catch(() => {}); });
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === ALARM) controller.maintain().catch(() => {}); });
chrome.proxy.settings.onChange.addListener(() => { controller.refreshToolbarIcon(); });

chrome.webRequest.onAuthRequired.addListener((details, callback) => {
  controller.proxyCredentials(details).then(callback, () => callback({ cancel: true }));
}, { urls: ["<all_urls>"] }, ["asyncBlocking"]);
chrome.webRequest.onBeforeRequest.addListener(details => { controller.observeNavigationStart(details).catch(() => {}); }, { urls: ["http://*/*", "https://*/*"], types: ["main_frame"] });
chrome.webRequest.onHeadersReceived.addListener(details => { controller.latency.observeResult(details); }, { urls: ["https://cp.cloudflare.com/*"], types: ["main_frame"] });
chrome.tabs.onRemoved.addListener(tabId => controller.latency.tabRemoved(tabId));
chrome.webRequest.onCompleted.addListener(details => {
  controller.finishRequest(details.requestId); controller.observeNavigationResult(details).catch(() => {});
}, { urls: ["<all_urls>"] });
chrome.webRequest.onErrorOccurred.addListener(details => {
  controller.finishRequest(details.requestId); controller.observeNavigationResult(details).catch(() => {});
}, { urls: ["<all_urls>"] });

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  // Only this extension's own pages may drive credentials or Chrome settings.
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) return false;
  const commands = {
    state: () => controller.publicState(),
    login: () => controller.login(message.serverAddress),
    logout: () => controller.logout(),
    sync: () => controller.sync(),
    pool: () => controller.choosePool(message.poolId),
    route: () => controller.chooseRoute(message.routeId),
    connect: () => controller.connect(),
    disconnect: () => controller.disconnect(),
    test: () => controller.testPool(),
  };
  const action = commands[message?.type];
  if (!action) { reply({ ok: false, error: "未知操作。" }); return false; }
  Promise.resolve().then(action).then(state => reply({ ok: true, state }), error => reply({ ok: false, error: error?.message || "操作未完成，请重试。" }));
  return true;
});
