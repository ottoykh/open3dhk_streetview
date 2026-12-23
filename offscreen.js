/* Blob URLs must be created in an extension-origin context with a DOM: a service worker has
 * no URL.createObjectURL, and a content script's blobs belong to the page's origin.
 * chrome.downloads drops the suggested filename for blob/data URLs, so the save happens
 * here via an anchor with the download attribute, which same-origin blobs honour. */
"use strict";

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.action !== "save-blobs") return false;
  try {
    const saved = [];
    for (const file of message.files || []) {
      const head = file.data.slice(0, file.data.indexOf(","));
      const mime = head.slice(5, head.indexOf(";")) || "application/octet-stream";
      const binary = atob(file.data.slice(file.data.indexOf(",") + 1));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = file.filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      saved.push(file.filename);
    }
    sendResponse({ ok: true, saved });
  } catch (error) {
    sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
  return false;
});