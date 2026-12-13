// 由 zh-tw.mjs 嵌入 Studio 的 Input 頁籤，沿用該頁的 React runtime。
export function traceGallery(jsx, span) {
  const items = span?.metadata?.dafeiyuPreviews;
  if (!Array.isArray(items)) return null;
  const images = items.filter(item => typeof item?.id === "string" && /^[a-f0-9]{32}$/.test(item.id)).slice(0, 20);
  if (!images.length) return null;
  function enlarge(src, title, opener) {
    const dialog = document.createElement("dialog");
    dialog.setAttribute("aria-label", title);
    dialog.style.cssText = "margin:auto;padding:12px;border:1px solid #555;border-radius:12px;background:#171717;color:white;max-width:95vw;max-height:95vh;box-shadow:0 0 0 100vmax #000b";
    const close = document.createElement("button");
    close.textContent = title + "　× 關閉";
    close.style.cssText = "cursor:pointer;display:block;margin:0 0 10px auto;color:white;font-size:14px";
    const image = new Image();
    image.src = src;
    image.alt = title;
    image.style.cssText = "display:block;max-width:88vw;max-height:80vh;object-fit:contain";
    dialog.append(close, image);
    dialog.onclick = e => { if (e.target !== image) dialog.close(); };
    function escape(event) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      dialog.close();
    }
    window.addEventListener("keydown", escape, true);
    dialog.onclose = () => {
      window.removeEventListener("keydown", escape, true);
      dialog.remove();
      opener.focus();
    };
    (opener.closest('[role="dialog"]') ?? document.body).append(dialog);
    dialog.showModal();
  }
  let photos = 0;
  const jump = jsx("button", {
    type: "button", title: "回到輸入預覽",
    style: { position: "sticky", top: 0, zIndex: 3, justifySelf: "start", cursor: "pointer",
      color: "CanvasText", background: "Canvas", border: "1px solid #8886",
      fontSize: 12, borderRadius: 16, padding: "4px 10px", boxShadow: "0 2px 6px #0002" },
    onClick: event => event.currentTarget.parentElement.parentElement.scrollTo({ top: 0 }),
    children: "↑ 回到預覽 · " + images.length + " 張",
  }, "preview-jump");
  return [jump, jsx("section", {
    "aria-label": "輸入預覽", style: { minWidth: 0, marginBottom: 10 },
    children: [
      jsx("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(128px, 100%), 1fr))", gap: 8 },
        children: images.map(item => {
          const video = item.kind === "frames";
          const title = video ? "影片六格拼圖 · 無音訊" : "圖片 " + (++photos);
          const src = "/dafeiyu/previews/" + item.id;
          return jsx("button", {
            type: "button", title: "放大" + title,
            style: { gridColumn: video ? "1 / -1" : undefined, cursor: "zoom-in", minWidth: 0, borderRadius: 8,
              border: "1px solid #8885", overflow: "hidden", textAlign: "left" },
            onClick: e => enlarge(src, title, e.currentTarget),
            children: [
              jsx("img", { src, alt: title, loading: "lazy",
                style: { display: "block", width: "100%", maxHeight: video ? 260 : 170, objectFit: "contain", background: "#101010" },
                onError: e => {
                  const img = e.currentTarget;
                  const attempt = Number(img.dataset.retry || 0);
                  if (attempt < 3) {
                    img.dataset.retry = String(attempt + 1);
                    setTimeout(() => { if (img.isConnected) img.src = src; }, 500 * (attempt + 1));
                  } else {
                    img.hidden = true;
                    img.style.display = "none";
                    img.parentElement.disabled = true;
                    img.parentElement.style.cursor = "default";
                    img.nextElementSibling.textContent = title + " · 已過期或無法預覽";
                  }
                },
              }, "image"),
              jsx("span", { style: { display: "block", fontSize: 12, padding: "6px 9px" }, children: title }, "caption"),
            ],
          }, item.id);
        }),
      }, "grid"),
    ],
  }, "dafeiyu-" + span.spanId)];
}
