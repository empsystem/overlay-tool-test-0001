import React, { useCallback, useRef, useState, useEffect } from "react";
import JSZip from "jszip";
import { saveAs } from "file-saver";
import { FileArchive, ImagePlus, Layers, Loader2, RefreshCw, Trash2, Upload, Download } from "lucide-react";

// --- LITE MODE constants ---
const IS_LITE = import.meta.env.VITE_FEATURE_PROFILE === 'lite';

// Viteの BASE_URL（dev は '/', build は vite.config.js の base が入る）
const BASE_URL =
  (typeof import.meta !== 'undefined' &&
   import.meta.env &&
   typeof import.meta.env.BASE_URL === 'string')
    ? import.meta.env.BASE_URL
    : '/';

// .envで明示されていればそれを優先。なければ BASE_URL + 'overlays/default.png'
const OVERLAY_PATH =
  import.meta.env.VITE_OVERLAY_PATH ??
  `${BASE_URL}${BASE_URL.endsWith('/') ? '' : '/'}overlays/default.png`;

const EXPORT_PX = Number(import.meta.env.VITE_EXPORT_PX ?? 1000);
const LITE_JPEG_QUALITY = Number(import.meta.env.VITE_JPEG_QUALITY ?? 0.95);
const MAX_W_RATIO = Number(import.meta.env.VITE_OVERLAY_MAX_W_RATIO ?? 1.0);
// --- /LITE MODE constants ---


// 一括処理の制限（用途に応じて調整してください）
const LIMITS = {
  MAX_FILES_PER_BATCH: 100,           // 一回の追加操作での最大枚数
  MAX_TOTAL_BYTES: 500 * 1024 * 1024, // 受け付け済み＋今回分の総容量上限（例: 500MB）
  MAX_PER_FILE_BYTES: 30 * 1024 * 1024, // 1枚あたり上限（例: 30MB）
  MAX_WIDTH: 8000,                    // 画像の最大横幅（px）
  MAX_HEIGHT: 8000,                   // 画像の最大縦幅（px）
};

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const k = 1024, sizes = ["B","KB","MB","GB","TB"];
  const i = Math.floor(Math.log(bytes)/Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`;
}

// ===== util =====
function clamp(n, min, max) { return Math.min(max, Math.max(min, n)); }
function fitByMaxWidth(origW, origH, maxW) {
  if (!maxW || origW <= maxW) return { w: origW, h: origH, ratio: 1 };
  const ratio = maxW / origW;
  return { w: Math.round(origW * ratio), h: Math.round(origH * ratio), ratio };
}
function suggestOutName(name, format = "png") {
  const dot = name.lastIndexOf(".");
  const base = dot > -1 ? name.slice(0, dot) : name;
  return base + "_overlay." + (format === "jpeg" ? "jpg" : "png");
}


// ===== square crop utils =====
// 画像(baseW, baseH)に対して、zoom・中心(cx,cy)から正方形のソース矩形を返す
// zoom=1 で短辺ぴったり。zoom>1 でより狭い領域（ズーム）。
// cx, cy は 0〜1 の正規化座標（画像全体に対する中心位置）
function computeSquareCropRect(baseW, baseH, zoom, cx, cy) {
  const shortSide = Math.min(baseW, baseH);
  const side = Math.max(1, Math.round(shortSide / Math.max(1, zoom))); // ズームで切り出しサイズが小さくなる

  // 目標中心（px）
  let centerX = Math.round(baseW * cx);
  let centerY = Math.round(baseH * cy);

  // 左上を算出して、はみ出さないようにクランプ
  let x = centerX - Math.floor(side / 2);
  let y = centerY - Math.floor(side / 2);
  x = Math.max(0, Math.min(baseW - side, x));
  y = Math.max(0, Math.min(baseH - side, y));

  return { x, y, size: side };
}

// itemごとの上書きがあればそれを優先し、なければ共通設定を使う。
// 返り値はクロップの有効/無効・ズーム・中心位置・出力ピクセル（最大8000にクランプ）。
function resolveCropForItem(item, common, baseBmp) {
  const o = item.cropOverride || {};
  const enabled = item.cropOverride ? true : common.enabled;
  const zoom = (o.zoom ?? common.zoom) || 1;
  const cx = (o.cx ?? common.cx) ?? 0.5;
  const cy = (o.cy ?? common.cy) ?? 0.5;
  const outPx = (o.outPx ?? common.outPx) || 0;

  // 極端な値の防止（最小32px相当までズーム可能）
  const shortSide = Math.min(baseBmp.width, baseBmp.height);
  const maxZoom = Math.max(1, shortSide / 32);

  return {
    enabled,
    zoom: Math.max(1, Math.min(maxZoom, zoom)),
    cx: Math.max(0, Math.min(1, cx)),
    cy: Math.max(0, Math.min(1, cy)),
    outPx: Math.max(0, Math.min(8000, outPx)),
  };
}


// 画像デコード（ImageBitmap 非対応ならフォールバック）
async function decodeBitmapFromFile(fileOrBlob) {
  try {
    if (typeof createImageBitmap !== "undefined") {
      const bmp = await createImageBitmap(fileOrBlob);
      return { width: bmp.width, height: bmp.height, drawable: bmp, close: () => bmp.close() };
    }
  } catch (e) {
    console.warn("createImageBitmap失敗、フォールバックへ:", e);
  }

  const url = URL.createObjectURL(fileOrBlob);
  try {
    const img = await new Promise((res, rej) => {
      const i = new Image();
      i.crossOrigin = "anonymous";
      i.onload = () => res(i);
      i.onerror = rej;
      i.src = url;
    });
    return { width: img.width, height: img.height, drawable: img, close: () => {} };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export default function OverlayBatchTool() {
  const [items, setItems] = useState([]);
  const [overlayFile, setOverlayFile] = useState(null);
  const [overlayURLText, setOverlayURLText] = useState("");
  const [exportLongEdge, setExportLongEdge] = useState(0);
  const [longEdgeInput, setLongEdgeInput] = useState("0");

  // ★ 初期値の変更：位置=中央、スケール=70%、不透明度=100%
  const [position, setPosition] = useState("center");
  const [scalePct, setScalePct] = useState(70);
  const [opacity, setOpacity] = useState(100);
  const [offsetX, setOffsetX] = useState(16);
  const [offsetY, setOffsetY] = useState(16);
  const [exportMaxW, setExportMaxW] = useState(0);
  const PREVIEW_MAX_W = 1024; // 好みで 768/1200 などに

  // ▼ トリミング（正方形）設定：共通デフォルト
  const [cropEnabled, setCropEnabled] = useState(false);
  const [cropZoom, setCropZoom] = useState(1);   // 1〜5程度を想定
  const [cropCx, setCropCx] = useState(0.5);     // 0〜1（中心X）
  const [cropCy, setCropCy] = useState(0.5);     // 0〜1（中心Y）
  const [cropOutputPx, setCropOutputPx] = useState(0); // 0=元の短辺そのまま
  const [cropOutputInput, setCropOutputInput] = useState("0"); // 表示用文字列
  const setCropOutput = (v) => {
    const n = Math.max(0, Math.min(8000, Math.round(Number(v) || 0)));
    setCropOutputPx(n);
    setCropOutputInput(String(n));
  };

  const [previewUrls, setPreviewUrls] = useState({});
  useEffect(() => {
    if (!overlayFile || items.length === 0) {
      setPreviewUrls({});
      return;
    }
  
    (async () => {
      try {
        const newPreviews = {};
        for (const it of items) {
          let baseFile = null;
  
          // items の中身に応じて File を準備
          if (it.file instanceof File) {
            baseFile = it.file;
          } else if (it.url) {
            // ObjectURL → Blob → File に変換
            const res = await fetch(it.url);
            const blob = await res.blob();
            baseFile = new File([blob], it.name || "image.png", { type: blob.type });
          } else {
            console.warn("Skip preview: no file/url in item", it);
            continue;
          }
  
          // 合成プレビューを生成
          const dataUrl = await composePreviewWithParams(baseFile, overlayFile, {
            position,
            scalePct,
            opacity,
            offsetX,
            offsetY,
            cropEnabled,
            cropCx,
            cropCy,
            cropZoom,
          });
          
          if (dataUrl) {
            newPreviews[it.id] = dataUrl;
          }
        }
        setPreviewUrls(newPreviews);
      } catch (err) {
        console.error("Preview generation error:", err);
      }
    })();
  }, [items, overlayFile, position, scalePct, opacity, offsetX, offsetY, cropEnabled, cropCx, cropCy, cropZoom]);
  
  
  
  // --- LITE MODE: lock all parameters ---
  // ※ 開発でも必ず LITE 固定を効かせるため、IS_LITE 判定を外して"無条件"で一度だけ実行
  useEffect(() => {
    // 位置・サイズ・不透明度・オフセットを固定（中央下 / 幅100%）
    setPosition('center-bottom');
    setScalePct(100);
    setOpacity(100);
    setOffsetX(0);
    setOffsetY(0);

    // 正方形 1000px / JPEG 高品質 を固定
    setExportLongEdge(EXPORT_PX);
    setLongEdgeInput(String(EXPORT_PX));
    setExportMaxW(0);
    setExportFormat('jpeg');
    setJpegQuality(LITE_JPEG_QUALITY);

    // 正方形トリミングを常時ON（中心 / ズーム=1 / 出力px=環境値）
    setCropEnabled(true);
    setCropCx(0.5);
    setCropCy(0.5);
    setCropZoom(1);
    setCropOutput(EXPORT_PX);
  }, []);
  // --- /LITE MODE ---

  // --- overlay png preload (always) ---
  useEffect(() => {
    let aborted = false;

    async function loadOverlay() {
      try {
        // dev でも本番でも壊れない安全なパス解決
        const base = import.meta.env.BASE_URL || (typeof document !== 'undefined' ? document.baseURI : '/');
        const url = new URL(OVERLAY_PATH || 'overlays/default.png', base).href;

        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) throw new Error(`overlay fetch failed: ${res.status}`);
        const blob = await res.blob();
        const file = new File([blob], 'overlay.png', { type: blob.type || 'image/png' });

        if (!aborted) {
          setOverlayFile(file);
          setOverlayPreviewUrl(url); // 左のプレビューにも表示
        }
      } catch (e) {
        console.error('overlay preload error:', e);
      }
    }

    loadOverlay();
    return () => { aborted = true; };
  }, []);
  // --- /overlay png preload ---



  // 出力形式: 'png' | 'jpeg'
  const [exportFormat, setExportFormat] = useState("png");
  // （任意）JPEG品質。必要なければ固定値でOK
  const [jpegQuality, setJpegQuality] = useState(0.92);
  // ▼ オーバーレイPNGのプレビュー用
  const [overlayPreviewUrl, setOverlayPreviewUrl] = useState("");
  const [overlayWH, setOverlayWH] = useState({ w: 0, h: 0 });

  // --- Overlay PNG をプリロードして overlayFile / プレビューURL を初期化 ---
  useEffect(() => {
    let aborted = false;
    (async () => {
      try {
        // まずパスをログに出しておくと白画面でも原因が追いやすい
        console.log('[OVERLAY_PATH]', OVERLAY_PATH);

        const res = await fetch(OVERLAY_PATH, { cache: 'no-store' });
        if (!res.ok) throw new Error(`overlay fetch failed: ${res.status}`);

        const blob = await res.blob();
        // Safari 対応： content-type が空でも PNG として扱えるよう保険を入れる
        const file = new File([blob], 'overlay.png', { type: blob.type || 'image/png' });

        if (!aborted) {
          setOverlayFile(file);            // 合成用に保持
          setOverlayPreviewUrl(OVERLAY_PATH); // 左パネルの<img>に表示
        }
      } catch (e) {
        console.error('Overlay preload failed:', e);
      }
    })();
    return () => { aborted = true; };
  }, []);
  // --- /Overlay PNG プリロード ---



  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState({ current: 0, total: 0 });

  // 一括プレビュー用のトリガー
  const [previewAllSeq, setPreviewAllSeq] = useState(0);

  const inputRef = useRef(null);
  const overlayFileRef = useRef(null);

  function computeRect(baseW, baseH, overlayW, overlayH, p) {
    const targetW = Math.max(1, Math.round((baseW * p.scalePct) / 100));
    const ratio = targetW / overlayW;
    const targetH = Math.max(1, Math.round(overlayH * ratio));
  
    let x = 0, y = 0;
    switch (p.position) {
      case "top-left":
        x = p.offsetX;
        y = p.offsetY;
        break;
      case "top-right":
        x = baseW - targetW - p.offsetX;
        y = p.offsetY;
        break;
      case "center":
        x = Math.round((baseW - targetW) / 2);
        y = Math.round((baseH - targetH) / 2);
        break;
      case "center-top":      // ★ 中央上
        x = Math.round((baseW - targetW) / 2);
        y = p.offsetY;
        break;
      case "center-bottom":   // ★ 中央下
        x = Math.round((baseW - targetW) / 2);
        y = baseH - targetH - p.offsetY;
        break;
      case "center-left":     // ★ 中央左
        x = p.offsetX;
        y = Math.round((baseH - targetH) / 2);
        break;
      case "center-right":    // ★ 中央右
        x = baseW - targetW - p.offsetX;
        y = Math.round((baseH - targetH) / 2);
        break;
      case "bottom-left":
        x = p.offsetX;
        y = baseH - targetH - p.offsetY;
        break;
      default: // bottom-right
        x = baseW - targetW - p.offsetX;
        y = baseH - targetH - p.offsetY;
        break;
    }
    return { x, y, w: targetW, h: targetH };
  }  

  // 追加ファイルを制限の範囲で受け付ける
  async function addFiles(files) {
    // 一度の操作での処理対象を上限までに切り詰め
    const incoming = Array.from(files).slice(0, LIMITS.MAX_FILES_PER_BATCH);

    // 既に受け付け済みの総容量
    const existingBytes = items.reduce((sum, it) => sum + (it.file?.size || 0), 0);

    const accepted = [];
    let acceptedBytes = 0;
    const rejects = []; // {name, reason}

    for (const f of incoming) {
      // ① 画像ファイルか
      if (!f.type?.startsWith?.("image/")) {
        rejects.push({ name: f.name, reason: "画像ファイルではありません" });
        continue;
      }

      // ② 1枚あたりの容量上限
      if (f.size > LIMITS.MAX_PER_FILE_BYTES) {
        rejects.push({
          name: f.name,
          reason: `1枚あたりの上限超過 (${formatBytes(f.size)} > ${formatBytes(LIMITS.MAX_PER_FILE_BYTES)})`
        });
        continue;
      }

      // ③ 総容量上限（既存＋今回 accepted 分＋このファイル）
      if (existingBytes + acceptedBytes + f.size > LIMITS.MAX_TOTAL_BYTES) {
        rejects.push({
          name: f.name,
          reason: `総容量上限 (${formatBytes(LIMITS.MAX_TOTAL_BYTES)}) を超えるため除外`
        });
        continue;
      }

      // ④ 画像の解像度上限（px）チェック
      let bmp;
      try {
        bmp = await decodeBitmapFromFile(f);
      } catch (e) {
        rejects.push({ name: f.name, reason: "画像の読み込みに失敗" });
        continue;
      }
      const w = bmp.width, h = bmp.height;
      if (w > LIMITS.MAX_WIDTH || h > LIMITS.MAX_HEIGHT) {
        if (bmp.close) bmp.close();
        rejects.push({
          name: f.name,
          reason: `解像度上限超過 (${w}×${h} > ${LIMITS.MAX_WIDTH}×${LIMITS.MAX_HEIGHT})`
        });
        continue;
      }

      // OK: 受け付け
      const url = URL.createObjectURL(f);
      const genId = (typeof crypto !== 'undefined' && crypto.randomUUID)
        ? crypto.randomUUID()
        : ('id-' + Math.random().toString(36).slice(2));
      accepted.push({ id: genId, name: f.name, file: f, url, w, h });

      acceptedBytes += f.size;
      if (bmp.close) bmp.close();
    }

    // 反映
    if (accepted.length) {
      setItems(prev => [...prev, ...accepted]);
    }

    // NGファイルの要約を通知（多すぎる時は先頭10件）
    if (rejects.length) {
      const lines = rejects.slice(0, 10).map(r => `- ${r.name}: ${r.reason}`).join("\n");
      const more = rejects.length > 10 ? `\n…他 ${rejects.length - 10} 件` : "";
      alert(`一部のファイルを受け付けられませんでした。\n${lines}${more}`);
    }

    // バッチ上限で切り詰めたときの注意
    if (files.length > incoming.length) {
      alert(`一度に追加できるのは最大 ${LIMITS.MAX_FILES_PER_BATCH} 枚です。残りは再度追加してください。`);
    }
  }


  const onDrop = useCallback(async (e) => {
    e.preventDefault();
    await addFiles(Array.from(e.dataTransfer.files || []));
  }, []);

  const onPickImages = useCallback(async (e) => {
    await addFiles(Array.from(e.target.files || []));
    e.currentTarget.value = "";
  }, []);

  const onPickOverlayFile = (e) => {
    const f = (e.target.files || [])[0];
    if (!f) return;
    if (!f.type.includes("png")) { alert("PNGを指定してください"); return; }
    setOverlayFile(f);
    setOverlayURLText(""); // ← URL欄をクリア（混乱防止）
  };

  const onOverlayURLApply = useCallback(async () => {
    if (!overlayURLText) return;
    const res = await fetch(overlayURLText, { cache: "no-store" });
    if (!res.ok) { alert("URLからPNGを取得できませんでした"); return; }
    const blob = await res.blob();
    setOverlayFile(new File([blob], "overlay.png", { type: "image/png" }));
  }, [overlayURLText]);

  // overlayFile が変わったらプレビューURLと寸法を更新
  useEffect(() => {
    if (!overlayFile) {
      setOverlayPreviewUrl("");
      setOverlayWH({ w: 0, h: 0 });
      return;
    }
    const url = URL.createObjectURL(overlayFile);
    setOverlayPreviewUrl(url);

    (async () => {
      try {
        const bmp = await decodeBitmapFromFile(overlayFile);
        setOverlayWH({ w: bmp.width, h: bmp.height });
        if (bmp.close) bmp.close();
      } catch { /* noop */ }
    })();

    return () => { URL.revokeObjectURL(url); };
  }, [overlayFile]);


  function fileToImage(input) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(img.src);
        resolve(img);
      };
      img.onerror = (e) => reject(e);
  
      if (input instanceof File || input instanceof Blob) {
        img.src = URL.createObjectURL(input);
      } else if (typeof input === "string") {
        // URL（ObjectURLやHTTPパス）が直接渡された場合も対応
        img.src = input;
      } else {
        reject(new Error("Unsupported input type for fileToImage: " + typeof input));
      }
    });
  }

  

  // 書き出し合成（トリミングONなら正方形出力。OFFなら長辺指定で従来通り）
  async function composeExportWithParams(item, overlayBmp, p) {
    const baseBmp = await decodeBitmapFromFile(item.file);

    // ▼ クロップ設定
    const crop = resolveCropForItem(
      item,
      { enabled: cropEnabled, zoom: cropZoom, cx: cropCx, cy: cropCy, outPx: cropOutputPx },
      baseBmp
    );

    // ソース矩形（クロップONなら正方形領域）
    let srcX = 0, srcY = 0, srcW = baseBmp.width, srcH = baseBmp.height;
    if (crop.enabled) {
      const r = computeSquareCropRect(baseBmp.width, baseBmp.height, crop.zoom, crop.cx, crop.cy);
      srcX = r.x; srcY = r.y; srcW = r.size; srcH = r.size;
    }

    // 出力サイズ決定
    let outW, outH, scale;
    if (crop.enabled) {
      // 指定あり→そのピクセル、指定なし→切り出し正方形のサイズ（=srcW）
      const target = (crop.outPx && crop.outPx > 0) ? crop.outPx : srcW;
      outW = target; outH = target;             // 正方形出力
      scale = target / srcW;                    // src領域→出力の拡大率
    } else {
      // 従来仕様：長辺ピクセル（0なら原寸）
      if (p.exportLongEdge && p.exportLongEdge > 0) {
        const longSide = Math.max(baseBmp.width, baseBmp.height);
        const r = p.exportLongEdge / longSide;
        outW = Math.max(1, Math.round(baseBmp.width * r));
        outH = Math.max(1, Math.round(baseBmp.height * r));
        scale = r;
      } else {
        outW = baseBmp.width;
        outH = baseBmp.height;
        scale = 1;
      }
    }

    const canvas = document.createElement("canvas");
    canvas.width = outW; canvas.height = outH;
    const ctx = canvas.getContext("2d", { alpha: true });

    ctx.save();
    ctx.setTransform(1,0,0,1,0,0);
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // ベース描画（クロップONならソース矩形を出力にフィット）
    if (crop.enabled) {
      ctx.drawImage(baseBmp.drawable, srcX, srcY, srcW, srcH, 0, 0, outW, outH);
    } else {
      ctx.drawImage(baseBmp.drawable, 0, 0, outW, outH);
    }

    // オーバーレイ（元画像座標→出力座標へ射影）
    ctx.globalAlpha = clamp(p.opacity / 100, 0, 1);
    const rFull = computeRect(baseBmp.width, baseBmp.height, overlayBmp.width, overlayBmp.height, p);

    let r;
    if (crop.enabled) {
      const s = outW / srcW;
      r = {
        x: Math.round((rFull.x - srcX) * s),
        y: Math.round((rFull.y - srcY) * s),
        w: Math.round(rFull.w * s),
        h: Math.round(rFull.h * s),
      };
    } else {
      r = {
        x: Math.round(rFull.x * scale),
        y: Math.round(rFull.y * scale),
        w: Math.round(rFull.w * scale),
        h: Math.round(rFull.h * scale),
      };
    }

    // --- Guard: keep overlay inside output canvas ---
    if (r.w > outW) {
      const k = outW / r.w;
      r.w = Math.floor(r.w * k);
      r.h = Math.floor(r.h * k);
    }
    if (r.h > outH) {
      const k = outH / r.h;
      r.w = Math.floor(r.w * k);
      r.h = Math.floor(r.h * k);
    }
    // 中央下に再配置
    r.x = Math.floor((outW - r.w) / 2);
    r.y = Math.floor(outH - r.h);
    // --- /Guard ---


    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = "high";
    ctx.drawImage(overlayBmp.drawable, r.x, r.y, r.w, r.h);

    ctx.restore();
    if (typeof baseBmp.close === "function") baseBmp.close();

    const mime = p.exportFormat === "jpeg" ? "image/jpeg" : "image/png";
    const q = p.exportFormat === "jpeg" ? (p.jpegQuality ?? 0.92) : undefined;

    const blob = await new Promise((res) =>
      canvas.toBlob((b) => res(b), mime, q)
    );

    return blob;
  }

  // プレビュー合成（小さめキャンバスに縮小して表示用）
  async function composePreviewWithParams(baseFile, overlayFile, p) {
    try {
      const baseBmp = await decodeBitmapFromFile(baseFile);
      const overlayBmp = await decodeBitmapFromFile(overlayFile);

      const previewSize = 600; // プレビュー表示のサイズ
      const canvas = document.createElement("canvas");
      canvas.width = previewSize;
      canvas.height = previewSize;
      const ctx = canvas.getContext("2d");

      // ベース画像を正方形にクロップして縮小描画
      const r = computeSquareCropRect(baseBmp.width, baseBmp.height, p.cropZoom, p.cropCx, p.cropCy);
      ctx.drawImage(
        baseBmp.drawable,
        r.x, r.y, r.size, r.size,
        0, 0, previewSize, previewSize
      );

      // オーバーレイを中央下に配置（横幅いっぱい）
      ctx.globalAlpha = clamp(p.opacity / 100, 0, 1);
      const targetW = previewSize;
      const ratio = targetW / overlayBmp.width;
      const targetH = overlayBmp.height * ratio;
      const x = 0;
      const y = previewSize - targetH;

      ctx.drawImage(overlayBmp.drawable, x, y, targetW, targetH);

      if (typeof baseBmp.close === "function") baseBmp.close();
      if (typeof overlayBmp.close === "function") overlayBmp.close();

      return canvas.toDataURL("image/jpeg", 0.8);
    } catch (e) {
      console.error("composePreviewWithParams failed", e);
      return null;
    }
  }



  // プレビューカード
  function PreviewCard({ item, params, overlayFile, previewAllSeq, onRemove }) {
    const [thumb, setThumb] = useState("");
    const [loading, setLoading] = useState(false);
  
    // パラメータ変更時は一旦クリア（古い見た目を残さない）
    useEffect(() => { setThumb(""); }, [params]);
  
    // 一括プレビューの合図が来たら生成（自動）
    useEffect(() => {
      if (!overlayFile) return;
      let cancelled = false;
    
      (async () => {
        setLoading(true);
        try {
          // 直接 overlayFile を渡す
          const url = await composePreviewWithParams(item.file, overlayFile, params);
          
          if (!cancelled && url) {
            setThumb(url);
          }
        } catch (e) {
          console.error("一括プレビュー失敗:", e);
        } finally {
          if (!cancelled) setLoading(false);
        }
      })();
    
      return () => { cancelled = true; };
    }, [previewAllSeq, overlayFile, params, item.file]);
    
  
    // 単体ダウンロードのみ維持
    const downloadOne = useCallback(async () => {
      if (!overlayFile) return;
      setLoading(true);
      try {
        const overlayBmp = await decodeBitmapFromFile(overlayFile);
        const blob = await composeExportWithParams(item, overlayBmp, {
          ...params,
          exportFormat,
          jpegQuality,
        });
        if (overlayBmp.close) overlayBmp.close();
        saveAs(blob, suggestOutName(item.name, exportFormat));
      } finally { setLoading(false); }
    }, [item, overlayFile, params, exportFormat, jpegQuality]);    
  
    return (
      <div className="bg-white rounded shadow overflow-hidden">
        <div className="p-2 border-b flex justify-between">
          <div>
            <p className="text-sm font-medium" title={item.name}>{item.name}</p>
            <p className="text-xs text-slate-500">{item.w}×{item.h}</p>
          </div>
          {/* 右側ボタンは削除（自動プレビューのため不要） */}
        </div>
        <div className="aspect-video flex items-center justify-center bg-slate-50">
          {thumb ? (
            <img src={thumb} alt="preview" className="max-h-64 object-contain" />
          ) : (
            <img src={item.url} alt="source" className="max-h-64 object-contain opacity-60" />
          )}
        </div>
        <div className="p-2 border-t flex justify-between items-center">
          {loading ? (
            <span className="text-xs text-slate-500">生成中...</span>
          ) : (
            <span className="text-xs text-slate-400">準備完了</span>
          )}
          <div className="flex gap-2">
            <button
              onClick={downloadOne}
              disabled={!overlayFile || loading}
              className="px-2 py-1 border rounded disabled:opacity-50"
            >
              <Download className="w-4 h-4 inline mr-1" />DL
            </button>
            <button
              onClick={onRemove}
              className="px-2 py-1 border rounded text-red-600 hover:bg-red-50"
            >
              削除
            </button>
          </div>
        </div>
      </div>
    );
  }
  

  // 一括プレビューボタン
  const onPreviewAll = useCallback(() => {
    if (!overlayFile || items.length === 0) {
      alert("先に入力画像とオーバーレイPNGを指定してください");
      return;
    }
    setPreviewAllSeq(s => s + 1);
  }, [overlayFile, items.length]);

  // ZIP一括
  const onZipAll = useCallback(async () => {
    if (!overlayFile) { alert("オーバーレイPNGを指定してください"); return; }
    if (!items.length) { alert("画像を追加してください"); return; }
  
    setBusy(true);
    setProgress({ current: 0, total: items.length });
  
    try {
      const overlayBmp = await decodeBitmapFromFile(overlayFile);
      try {
        const p = {
          position, scalePct, opacity, offsetX, offsetY,
          exportLongEdge, // ★ 長辺のみ
          exportFormat,
          jpegQuality,
        };
  
        const zip = new JSZip();
        for (let i = 0; i < items.length; i++) {
          const it = items[i];
          const blob = await composeExportWithParams(it, overlayBmp, p);
          zip.file(suggestOutName(it.name, exportFormat), blob);
          setProgress({ current: i + 1, total: items.length });
          // UI更新のために譲る
          // eslint-disable-next-line no-await-in-loop
          await new Promise(r => setTimeout(r, 0));
        }
  
        const out = await zip.generateAsync({ type: "blob" });
        saveAs(out, `overlay_outputs_${new Date().toISOString().slice(0,10)}.zip`);
      } finally {
        if (typeof overlayBmp?.close === "function") overlayBmp.close();
      }
    } catch (e) {
      console.error("ZIP一括でエラー:", e);
      alert("ZIP一括でエラーが発生しました。ブラウザのコンソールを確認してください。");
    } finally {
      setBusy(false);
    }
  }, [items, overlayFile, position, scalePct, opacity, offsetX, offsetY, exportLongEdge, exportFormat, jpegQuality]);
  
  const clearAll = useCallback(() => {
    items.forEach(it => { try { URL.revokeObjectURL(it.url); } catch {} });
    setItems([]);
  }, [items]);

  // 個別削除
  const removeItem = useCallback((id) => {
    setItems(prev => prev.filter(it => it.id !== id));
    setPreviewUrls(prev => {
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
  }, []);

  return (
    <div className="min-h-screen bg-slate-50 text-slate-800">
      <header className="sticky top-0 bg-white border-b p-2 flex items-center gap-3">
        <h1 className="font-bold flex items-center gap-2">
          <Layers className="w-5 h-5" /> 画像オーバーレイ一括処理
        </h1>
        <div className="ml-auto flex items-center gap-2">
          <span className="text-xs text-slate-500 mr-2">
            {items.length} 枚 / 合計 {formatBytes(items.reduce((s, it) => s + (it.file?.size || 0), 0))}
          </span>
          <button
            onClick={onPreviewAll}
            disabled={busy || !items.length || !overlayFile}
            className="px-3 py-2 rounded-2xl bg-white border shadow-sm disabled:opacity-50"
          >
            <RefreshCw className="w-4 h-4 inline mr-1" />
            一括プレビュー
          </button>
          <button
            onClick={onZipAll}
            disabled={busy || !items.length || !overlayFile}
            className="px-3 py-2 rounded-2xl shadow-sm bg-slate-900 text-white disabled:opacity-50"
          >
            {busy ? (
              <>
                <Loader2 className="w-4 h-4 inline animate-spin mr-1" />
                書き出し中 {progress.current}/{progress.total}
              </>
            ) : (
              <>
                <FileArchive className="w-4 h-4 inline mr-1" />
                ZIPで一括書き出し
              </>
            )}
          </button>
        </div>
      </header>

      <main className="max-w-6xl mx-auto p-4 grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* 左パネル：入力・設定（LITE版） */}
        <section className="space-y-4">
          {/* 画像追加 */}
          <div className="bg-white rounded shadow p-3 space-y-2">
            <h2 className="font-semibold flex items-center gap-2">
              <span className="inline-flex"><svg width="0" height="0"/></span>
              画像追加
            </h2>
            <div
              onDrop={onDrop}
              onDragOver={(e)=>e.preventDefault()}
              className="border-2 border-dashed rounded p-4 text-center bg-slate-50"
            >
              <p>ここに画像をドロップ</p>
              <button onClick={()=>inputRef.current?.click()} className="px-2 py-1 border rounded">ファイル選択</button>
              <input ref={inputRef} type="file" multiple accept="image/*" className="hidden" onChange={onPickImages}/>
            </div>

            <button onClick={clearAll} className="px-2 py-1 border rounded flex items-center gap-1">
              全削除
            </button>

            <p className="text-xs text-red-600">
              ⚠️一度に追加できる画像は最大 {LIMITS.MAX_FILES_PER_BATCH} 枚<br/>
              1枚あたり {formatBytes(LIMITS.MAX_PER_FILE_BYTES)} まで、総容量 {formatBytes(LIMITS.MAX_TOTAL_BYTES)} を超えると追加できません。
            </p>
          </div>

          {/* 固定オーバーレイ（プレビューのみ） */}
          <div className="bg-white rounded shadow p-3 space-y-2">
            <h2 className="font-semibold">オーバーレイPNG（固定）</h2>
            <div className="border rounded p-2 text-center">
              {overlayPreviewUrl ? (
                <img src={overlayPreviewUrl} alt="overlay" className="inline-block max-w-full h-auto" />
              ) : (
                <p>読み込み中...</p>
              )}
              <p className="text-xs text-slate-500">位置: 中央下 / 幅: ベースの100%</p>
              <p className="text-xs text-slate-500">出力: JPEG / {EXPORT_PX}×{EXPORT_PX} / 高品質</p>
            </div>
          </div>
        </section>

        {/* 右：プレビュー一覧 */}
        <section className="lg:col-span-2 space-y-3">
          <h2 className="font-semibold">プレビュー ({items.length})</h2>
          {items.length === 0 ? (
            <div className="p-6 text-center border rounded bg-white">画像を追加してください</div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {items.map(it => (
                <PreviewCard
                  key={it.id}
                  item={it}
                  overlayFile={overlayFile}
                  params={{
                    position,
                    scalePct,
                    opacity,
                    offsetX,
                    offsetY,
                    cropEnabled,
                    cropCx,
                    cropCy,
                    cropZoom,
                    exportLongEdge,
                  }}
                  previewAllSeq={previewAllSeq}
                  onRemove={() => removeItem(it.id)}
                />
              ))}
            </div>
          )}
        </section>

      </main>
    </div>
  );
}