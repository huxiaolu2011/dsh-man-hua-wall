// 分享卡片（2026-12-25 Morty）：单本分享卡（推荐/新刊详情/已收藏）
// + 每周想订合集图（封面拼图+清单+总价）。canvas 现场画美漫风图片，
// 可下载 PNG、复制图片、或系统分享发群。纯前端生成，不经服务器、
// 不用 AI；封面是站内同源图（blob/打包资源），canvas 不污染。
// 卡面固定新闻纸浅色（和页面白天模式同色），不随黑夜模式变。
//
// 文字完整显示、绝不省略（2026-12-25 Morty 反馈卡里有省略号）：
// 所有文字先量好再定画布高度——长了自动换行、字号逐级缩小，
// 还装不下就把卡拉长，没有任何一处截断或加省略号。
import { useEffect, useRef, useState } from "react";

export interface ShareCardScore {
  label: string;
  score: number | null;
  labelText?: string | null;
  color: string;
}

export interface ShareCardData {
  title: string;
  subtitle?: string | null;
  badge: string;
  badgeColor: string;
  coverSrc: string | null;
  meta: string[];
  scores: ShareCardScore[];
  reasonLabel: string;
  reason: string;
}

export interface ShareListItem {
  title: string;
  variantName: string;
  artist?: string | null;
  priceText: string;
  coverSrc: string | null;
  badgeColor: string;
}

export interface ShareListData {
  title: string;
  subtitle: string;
  badge: string;
  items: ShareListItem[];
  totalText: string;
  totalNote?: string | null;
}

const W = 1080;
const INK = "#211f1b";
const PAPER = "#f2efe8";
const PANEL = "#fffdf8";
const DIM = "#5f5a50";
const POP = "#f2c94c";
const FONT =
  '"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans SC",system-ui,sans-serif';

function setFont(
  ctx: CanvasRenderingContext2D,
  weight: number,
  size: number,
) {
  ctx.font = `${weight} ${size}px ${FONT}`;
}

// 完整换行：返回全部行，永不截断。保留原文的换行分段。
function wrapText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split(/\n+/)) {
    const clean = paragraph.replace(/\s+/g, " ").trim();
    if (!clean) continue;
    let line = "";
    for (const char of clean) {
      if (line && ctx.measureText(line + char).width > maxWidth) {
        // 英文单词尽量不拆：行里有靠后的空格就从空格处断，
        // 后半截挪到下一行；没有可用空格（中文长句/超长单词）
        // 才逐字断。
        const spaceAt = line.lastIndexOf(" ");
        if (spaceAt > line.length * 0.45) {
          lines.push(line.slice(0, spaceAt).trimEnd());
          line = line.slice(spaceAt + 1) + (char === " " ? "" : char);
        } else {
          lines.push(line.trimEnd());
          line = char === " " ? "" : char;
        }
      } else {
        line += char;
      }
    }
    if (line.trim()) lines.push(line.trimEnd());
  }
  return lines.length > 0 ? lines : [""];
}

interface FittedText {
  size: number;
  lines: string[];
  lineHeight: number;
  height: number;
}

// 逐级缩字号，直到行数不超过目标；最小字号还超就全画出来
// （卡高随之拉长），不截断。
function fitText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  weight: number,
  sizes: number[],
  targetLines: number,
  lineHeightRatio = 1.3,
): FittedText {
  let fitted: FittedText | null = null;
  for (const size of sizes) {
    setFont(ctx, weight, size);
    const lines = wrapText(ctx, text, maxWidth);
    const lineHeight = Math.round(size * lineHeightRatio);
    fitted = { size, lines, lineHeight, height: lines.length * lineHeight };
    if (lines.length <= targetLines) break;
  }
  // sizes 非空，fitted 必有值。
  return fitted as FittedText;
}

function drawFitted(
  ctx: CanvasRenderingContext2D,
  fitted: FittedText,
  weight: number,
  x: number,
  top: number,
  color: string,
): number {
  setFont(ctx, weight, fitted.size);
  ctx.fillStyle = color;
  ctx.textBaseline = "middle";
  fitted.lines.forEach((line, i) => {
    ctx.fillText(line, x, top + fitted.lineHeight * i + fitted.lineHeight / 2);
  });
  return top + fitted.height;
}

// 单行文字缩字号塞进宽度；缩到最小还塞不下就换行全画。
function fitInline(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  weight: number,
  sizes: number[],
): FittedText {
  return fitText(ctx, text, maxWidth, weight, sizes, 1, 1.25);
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

async function loadCover(src: string | null): Promise<HTMLImageElement | null> {
  if (!src) return null;
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function drawCover(
  ctx: CanvasRenderingContext2D,
  cover: HTMLImageElement | null,
  x: number,
  y: number,
  w: number,
  h: number,
  fallbackTitle: string,
  fallbackColor: string,
  fallbackNote: string,
) {
  ctx.fillStyle = "rgba(53,49,41,0.30)";
  ctx.fillRect(x + 10, y + 10, w, h);
  if (cover) {
    const scale = Math.max(w / cover.width, h / cover.height);
    const dw = cover.width * scale;
    const dh = cover.height * scale;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.drawImage(cover, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
    ctx.restore();
  } else {
    ctx.fillStyle = fallbackColor;
    ctx.fillRect(x, y, w, h);
    const fitted = fitText(
      ctx,
      fallbackTitle,
      w - 40,
      900,
      [44, 38, 32, 28, 24, 20],
      Math.max(2, Math.floor((h - 90) / 36)),
    );
    drawFitted(ctx, fitted, 900, x + 20, y + 24, "#ffffff");
    setFont(ctx, 700, Math.min(30, Math.max(20, w / 10)));
    ctx.fillStyle = "#ffffff";
    ctx.textBaseline = "middle";
    ctx.fillText(fallbackNote, x + 20, y + h - 36);
  }
  ctx.lineWidth = 5;
  ctx.strokeStyle = INK;
  ctx.strokeRect(x, y, w, h);
}

// 页眉：徽章 + 墙名 + 黄线。徽章文字长就缩字号，不截断。
function drawHeader(
  ctx: CanvasRenderingContext2D,
  badge: string,
  badgeColor: string,
) {
  const wall = "漫画推荐墙";
  setFont(ctx, 900, 36);
  const wallW = ctx.measureText(wall).width;
  const badgeFit = fitInline(
    ctx,
    badge,
    W - 128 - wallW - 24 - 44,
    900,
    [34, 30, 26, 22, 19],
  );
  setFont(ctx, 900, badgeFit.size);
  const badgeTextW = Math.max(
    ...badgeFit.lines.map((line) => ctx.measureText(line).width),
  );
  const badgeW = badgeTextW + 44;
  const badgeH = Math.max(58, badgeFit.height + 18);
  ctx.fillStyle = badgeColor;
  roundRect(ctx, 64, 60, badgeW, badgeH, 12);
  ctx.fill();
  drawFitted(
    ctx,
    badgeFit,
    900,
    86,
    60 + (badgeH - badgeFit.height) / 2,
    "#ffffff",
  );
  ctx.fillStyle = INK;
  setFont(ctx, 900, 36);
  ctx.textBaseline = "middle";
  ctx.fillText(wall, W - 64 - wallW, 60 + badgeH / 2);
  const lineY = 60 + badgeH + 22;
  ctx.fillStyle = POP;
  ctx.fillRect(64, lineY, W - 128, 8);
  return lineY + 8;
}

function drawFrame(ctx: CanvasRenderingContext2D, height: number) {
  ctx.fillStyle = PAPER;
  ctx.fillRect(0, 0, W, height);
  ctx.fillStyle = "rgba(53,49,41,0.10)";
  for (let y = 36; y < Math.min(560, height - 20); y += 34) {
    for (let x = 36 + ((y / 34) % 2) * 17; x < W - 20; x += 34) {
      ctx.beginPath();
      ctx.arc(x, y, 3.2, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.fillStyle = "rgba(53,49,41,0.25)";
  ctx.fillRect(40, 40, W - 56, height - 56);
  ctx.fillStyle = PANEL;
  ctx.fillRect(24, 24, W - 48, height - 48);
  ctx.lineWidth = 6;
  ctx.strokeStyle = INK;
  ctx.strokeRect(24, 24, W - 48, height - 48);
}

function todayText(): string {
  const today = new Date();
  return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
}

// 页脚：日期左、说明右；说明长就缩字号/换行，完整画出。
// 返回页脚占的高度（先量后画共用）。
function footerLayout(ctx: CanvasRenderingContext2D, note: string) {
  const date = todayText();
  setFont(ctx, 700, 28);
  const dateW = ctx.measureText(date).width;
  const fitted = fitText(
    ctx,
    note,
    W - 128 - dateW - 32,
    700,
    [28, 25, 22],
    2,
  );
  return { date, fitted, height: Math.max(36, fitted.height) };
}

function drawFooter(
  ctx: CanvasRenderingContext2D,
  note: string,
  top: number,
): number {
  const { date, fitted, height } = footerLayout(ctx, note);
  ctx.fillStyle = DIM;
  setFont(ctx, 700, 28);
  ctx.textBaseline = "middle";
  ctx.fillText(date, 64, top + height / 2);
  setFont(ctx, 700, fitted.size);
  fitted.lines.forEach((line, i) => {
    const lineW = ctx.measureText(line).width;
    ctx.fillText(
      line,
      W - 64 - lineW,
      top + fitted.lineHeight * i + fitted.lineHeight / 2,
    );
  });
  return top + height;
}

function measureCtx(): CanvasRenderingContext2D {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas 不可用");
  return ctx;
}

function canvasBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("生成图片失败"));
    }, "image/png");
  });
}

export async function renderShareCard(data: ShareCardData): Promise<Blob> {
  const measure = measureCtx();
  const coverX = 64;
  const coverW = 408;
  const coverH = Math.round((coverW * 738) / 480);
  const colX = 516;
  const colW = W - 64 - colX;

  // 先量右栏：书名/副题/元信息/分数全部完整排版，高度不够就拉长卡。
  const titleFit = fitText(measure, data.title, colW, 900, [58, 52, 46, 40, 36, 32], 3);
  const subtitleFit = data.subtitle
    ? fitText(measure, data.subtitle, colW, 600, [32, 28, 25], 2)
    : null;
  const metaFits = data.meta
    .filter((line) => line.trim())
    .map((line) => fitText(measure, line, colW, 700, [32, 29, 26], 2));
  const scoreLayouts = data.scores.map((score) => {
    const value =
      score.score === null
        ? "待评"
        : `${score.score}${score.labelText ? ` · ${score.labelText}` : ""}`;
    const valueFit = fitText(
      measure,
      value,
      colW - 168,
      900,
      [52, 46, 40, 35, 31, 27],
      2,
      1.15,
    );
    return { score, valueFit, height: Math.max(56, valueFit.height + 8) + 46 };
  });
  const rightHeight =
    titleFit.height +
    (subtitleFit ? subtitleFit.height + 8 : 0) +
    18 +
    metaFits.reduce((sum, fit) => sum + fit.height + 10, 0) +
    (metaFits.length > 0 ? 14 : 0) +
    scoreLayouts.reduce((sum, layout) => sum + layout.height + 14, 0);

  const reasonFit = fitText(
    measure,
    data.reason,
    W - 200,
    600,
    [37, 34, 31, 28],
    8,
    1.42,
  );
  const reasonLabelFit = fitText(
    measure,
    data.reasonLabel,
    W - 200,
    900,
    [33, 30, 27],
    1,
  );
  const footerNote = "分数为市场讨论/潜力评估，不构成购买建议";
  const footer = footerLayout(measure, footerNote);

  // 页眉高度与徽章行数有关，先按一行动画，量的时候取同口径上限。
  const headerBottom = 148;
  const contentTop = headerBottom + 36;
  const mainHeight = Math.max(coverH, rightHeight);
  const reasonBoxY = contentTop + mainHeight + 44;
  const reasonBoxH =
    30 + reasonLabelFit.height + 14 + reasonFit.height + 34;
  const needed =
    reasonBoxY + reasonBoxH + 34 + footer.height + 52;
  const height = Math.max(1350, needed);
  const extra = height - needed;

  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas 不可用");
  drawFrame(ctx, height);
  const drawnHeaderBottom = drawHeader(ctx, data.badge, data.badgeColor);
  const top = Math.max(contentTop, drawnHeaderBottom + 36);

  const cover = await loadCover(data.coverSrc);
  drawCover(
    ctx,
    cover,
    coverX,
    top,
    coverW,
    coverH,
    data.title,
    data.badgeColor,
    "封面待补",
  );

  let y = top + 6;
  y = drawFitted(ctx, titleFit, 900, colX, y, INK);
  if (subtitleFit) {
    y += 8;
    y = drawFitted(ctx, subtitleFit, 600, colX, y, DIM);
  }
  y += 18;
  for (const fit of metaFits) {
    y = drawFitted(ctx, fit, 700, colX, y, INK) + 10;
  }
  if (metaFits.length > 0) y += 14;
  for (const { score, valueFit } of scoreLayouts) {
    ctx.fillStyle = DIM;
    setFont(ctx, 800, 28);
    ctx.textBaseline = "middle";
    ctx.fillText(score.label, colX, y + 28);
    drawFitted(ctx, valueFit, 900, colX + 168, y, score.color);
    const barY = y + Math.max(56, valueFit.height + 8) + 6;
    ctx.fillStyle = "#e4dfd2";
    roundRect(ctx, colX, barY, colW, 22, 11);
    ctx.fill();
    if (score.score !== null) {
      ctx.fillStyle = score.color;
      roundRect(
        ctx,
        colX,
        barY,
        Math.max(22, (colW * Math.min(100, Math.max(0, score.score))) / 100),
        22,
        11,
      );
      ctx.fill();
    }
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#b7ae9b";
    roundRect(ctx, colX, barY, colW, 22, 11);
    ctx.stroke();
    y = barY + 22 + 14;
  }

  const boxY = top + mainHeight + 44;
  const boxH = reasonBoxH + extra;
  ctx.fillStyle = "#f7f4ed";
  roundRect(ctx, 64, boxY, W - 128, boxH, 20);
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = INK;
  roundRect(ctx, 64, boxY, W - 128, boxH, 20);
  ctx.stroke();
  let boxTextY = drawFitted(
    ctx,
    reasonLabelFit,
    900,
    100,
    boxY + 30,
    data.badgeColor,
  );
  boxTextY += 14;
  drawFitted(ctx, reasonFit, 600, 100, boxTextY, INK);

  drawFooter(ctx, footerNote, boxY + boxH + 34);
  return canvasBlob(canvas);
}

export async function renderShareListCard(
  data: ShareListData,
): Promise<Blob> {
  const measure = measureCtx();
  const innerW = W - 128;
  const titleFit = fitText(measure, data.title, innerW, 900, [60, 54, 48, 42, 37], 2);
  const subtitleFit = fitText(measure, data.subtitle, innerW, 700, [34, 31, 28], 2);

  // 封面拼图：本数越多列越多，封面越小，全部封面都进图。
  const count = data.items.length;
  const cols = count <= 1 ? 1 : count <= 4 ? 2 : count <= 9 ? 3 : count <= 16 ? 4 : 5;
  const gap = 18;
  // 单本/两本时封面不撑满整宽，免得裁掉上下；拼图居中。
  const coverW = Math.min(
    470,
    Math.floor((innerW - gap * (cols - 1)) / cols),
  );
  const coverH = Math.round((coverW * 738) / 480);
  const collageX =
    64 + Math.floor((innerW - (cols * coverW + (cols - 1) * gap)) / 2);
  const rows = Math.ceil(count / cols);
  const collageH = rows * coverH + (rows - 1) * gap;

  // 清单逐条完整换行：书名 — 变体（画师） 价格。
  const itemFits = data.items.map((item, index) => {
    const text = `${index + 1}. ${item.title} — ${item.variantName}${
      item.artist ? `（${item.artist}）` : ""
    } · ${item.priceText}`;
    return fitText(measure, text, innerW, 700, [34, 31, 28, 26], 2, 1.35);
  });
  const listH = itemFits.reduce((sum, fit) => sum + fit.height + 16, 0);

  const totalFit = fitText(measure, data.totalText, innerW - 72, 900, [46, 42, 38, 34], 2);
  const totalNoteFit = data.totalNote
    ? fitText(measure, data.totalNote, innerW - 72, 700, [30, 27, 24], 2)
    : null;
  const totalBoxH =
    28 + totalFit.height + (totalNoteFit ? totalNoteFit.height + 8 : 0) + 28;
  const footerNote = "价格为定价，实际以店里确认为准";
  const footer = footerLayout(measure, footerNote);

  const headerBottom = 148;
  const titleTop = headerBottom + 34;
  const collageTop =
    titleTop + titleFit.height + 10 + subtitleFit.height + 34;
  const listTop = collageTop + collageH + 40;
  const totalTop = listTop + listH + 22;
  const height = Math.max(
    1200,
    totalTop + totalBoxH + 34 + footer.height + 52,
  );

  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas 不可用");
  drawFrame(ctx, height);
  drawHeader(ctx, data.badge, "#9a4b08");

  let y = drawFitted(ctx, titleFit, 900, 64, titleTop, INK);
  y += 10;
  drawFitted(ctx, subtitleFit, 700, 64, y, DIM);

  const covers = await Promise.all(
    data.items.map((item) => loadCover(item.coverSrc)),
  );
  data.items.forEach((item, index) => {
    const col = index % cols;
    const row = Math.floor(index / cols);
    drawCover(
      ctx,
      covers[index] ?? null,
      collageX + col * (coverW + gap),
      collageTop + row * (coverH + gap),
      coverW,
      coverH,
      item.title,
      item.badgeColor,
      "封面待补",
    );
  });

  y = listTop;
  itemFits.forEach((fit) => {
    y = drawFitted(ctx, fit, 700, 64, y, INK) + 16;
  });

  ctx.fillStyle = "#f7ead2";
  roundRect(ctx, 64, totalTop, innerW, totalBoxH, 20);
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = INK;
  roundRect(ctx, 64, totalTop, innerW, totalBoxH, 20);
  ctx.stroke();
  let totalY = drawFitted(ctx, totalFit, 900, 100, totalTop + 28, "#7c3d06");
  if (totalNoteFit) {
    totalY += 8;
    drawFitted(ctx, totalNoteFit, 700, 100, totalY, "#7c3d06");
  }

  drawFooter(ctx, footerNote, totalTop + totalBoxH + 34);
  return canvasBlob(canvas);
}

function ShareImageButton({
  label,
  ariaLabel,
  dialogLabel,
  imageAlt,
  fileName,
  shareTitle,
  generate,
  primary = false,
}: {
  label: string;
  ariaLabel: string;
  dialogLabel: string;
  imageAlt: string;
  fileName: string;
  shareTitle: string;
  generate: () => Promise<Blob>;
  primary?: boolean;
}) {
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const blobRef = useRef<Blob | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useEffect(
    () => () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    },
    [previewUrl],
  );

  useEffect(() => {
    if (!previewUrl) return;
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      event.preventDefault();
      setPreviewUrl(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      if (previous?.isConnected) previous.focus();
    };
  }, [previewUrl]);

  const runGenerate = async () => {
    setBusy(true);
    setStatus("");
    try {
      const blob = await generate();
      blobRef.current = blob;
      setPreviewUrl(URL.createObjectURL(blob));
    } catch {
      setStatus("生成失败，再点一次试试。");
    } finally {
      setBusy(false);
    }
  };

  const download = () => {
    if (!previewUrl) return;
    const a = document.createElement("a");
    a.href = previewUrl;
    a.download = fileName;
    a.click();
    setStatus("已下载，去相册/下载里发群。");
  };

  const copyImage = async () => {
    const blob = blobRef.current;
    if (!blob) return;
    try {
      await navigator.clipboard.write([
        new ClipboardItem({ "image/png": blob }),
      ]);
      setStatus("图片已复制，粘贴到群里就行。");
    } catch {
      setStatus("这个环境复制不了图片，用下载或长按图片保存。");
    }
  };

  const share = async () => {
    const blob = blobRef.current;
    if (!blob) return;
    const file = new File([blob], fileName, { type: "image/png" });
    try {
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: shareTitle });
        setStatus("");
      } else {
        setStatus("这个环境不支持系统分享，用下载或复制图片。");
      }
    } catch {
      // 用户取消分享不算失败。
    }
  };

  return (
    <>
      <button
        type="button"
        disabled={busy}
        onClick={() => void runGenerate()}
        aria-label={ariaLabel}
        className={
          primary
            ? "flex min-h-11 items-center gap-1.5 rounded-lg border-[1.5px] border-[var(--ink)] px-4 text-sm font-black whitespace-nowrap text-white shadow-[2px_2px_0_0_var(--shadow)] disabled:opacity-50"
            : "flex min-h-11 items-center gap-1.5 rounded-full border-[1.5px] border-[var(--control-border)] bg-[var(--chip)] px-4 text-sm font-bold whitespace-nowrap disabled:opacity-50"
        }
        style={
          primary ? { backgroundColor: "var(--preorder-badge)" } : undefined
        }
      >
        {busy ? "生成中" : label}
      </button>
      {status && !previewUrl && (
        <span role="status" className="text-sm font-bold">
          {status}
        </span>
      )}
      {previewUrl && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-[var(--overlay)] p-4"
          onClick={() => setPreviewUrl(null)}
        >
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-label={dialogLabel}
            tabIndex={-1}
            onKeyDown={(event) => {
              if (event.key !== "Tab") return;
              const focusable = event.currentTarget.querySelectorAll<HTMLElement>(
                "button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex='-1'])",
              );
              if (focusable.length === 0) return;
              const first = focusable[0];
              const last = focusable[focusable.length - 1];
              if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
              } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
              }
            }}
            className="max-h-[94dvh] w-full max-w-md overflow-y-auto rounded-2xl border-[1.5px] border-[var(--line)] bg-[var(--surface)] p-4 text-[var(--text)]"
            onClick={(event) => event.stopPropagation()}
          >
            {/* 整张图一屏看全（限高居中），不再打开就只看到下半截、
                像顶部被裁掉（2026-12-25 Morty 反馈分享卡不对）。 */}
            <img
              src={previewUrl}
              alt={imageAlt}
              className="mx-auto max-h-[66dvh] w-auto max-w-full rounded-xl border-[1.5px] border-[var(--ink)] object-contain"
            />
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={download}
                aria-label="下载分享图片"
                className="min-h-11 flex-1 rounded-lg border-[1.5px] border-[var(--ink)] px-3 text-sm font-black whitespace-nowrap text-white shadow-[2px_2px_0_0_var(--shadow)]"
                style={{ backgroundColor: "var(--preorder-badge)" }}
              >
                下载图片
              </button>
              <button
                type="button"
                onClick={() => void copyImage()}
                aria-label="复制分享图片，粘贴发群"
                className="min-h-11 flex-1 rounded-lg border-[1.5px] border-[var(--control-border)] bg-[var(--chip)] px-3 text-sm font-bold whitespace-nowrap"
              >
                复制图片
              </button>
              <button
                type="button"
                onClick={() => void share()}
                aria-label="用系统分享发送分享图片"
                className="min-h-11 flex-1 rounded-lg border-[1.5px] border-[var(--control-border)] bg-[var(--chip)] px-3 text-sm font-bold whitespace-nowrap"
              >
                分享
              </button>
              <button
                type="button"
                onClick={() => setPreviewUrl(null)}
                aria-label="关闭分享图片预览"
                className="min-h-11 rounded-lg border-[1.5px] border-[var(--control-border)] bg-[var(--chip)] px-3 text-sm font-bold whitespace-nowrap"
              >
                关闭
              </button>
            </div>
            {status && (
              <p role="status" className="mt-2 text-sm font-bold">
                {status}
              </p>
            )}
            <p className="mt-2 text-xs text-[var(--dim)]">
              复制/分享在部分环境会被拦，拦了就下载图片，或长按图片保存。
            </p>
          </div>
        </div>
      )}
    </>
  );
}

function safeFileName(title: string, suffix: string): string {
  const clean = title.replace(/[\\/:*?"<>|]/g, " ").trim() || "漫画";
  return `${clean}-${suffix}.png`;
}

export function ShareCardButton({ data }: { data: ShareCardData }) {
  return (
    <ShareImageButton
      label="生成分享卡"
      ariaLabel={`生成《${data.title}》分享卡片图片，下载或复制发群`}
      dialogLabel={`《${data.title}》分享卡片预览`}
      imageAlt={`《${data.title}》分享卡片：封面、书名、分数和一句理由`}
      fileName={safeFileName(data.title, "分享卡")}
      shareTitle={data.title}
      generate={() => renderShareCard(data)}
    />
  );
}

export function ShareListButton({
  data,
  label,
}: {
  data: ShareListData;
  label: string;
}) {
  return (
    <ShareImageButton
      primary
      label={label}
      ariaLabel={`生成${data.title}合集分享图：${data.items.length} 个想预定变体的封面拼图、清单和总价，下载或复制发群`}
      dialogLabel={`${data.title}合集分享图预览`}
      imageAlt={`${data.title}合集分享图：封面拼图、想预定清单和总价`}
      fileName={safeFileName(data.title, "想订合集")}
      shareTitle={data.title}
      generate={() => renderShareListCard(data)}
    />
  );
}
