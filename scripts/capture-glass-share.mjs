import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, ".tmp-glass-share");
const deskDir = join(
  process.env.USERPROFILE ?? "",
  "OneDrive",
  "Desktop",
  "wooyeol-ui-share-2026-08-13",
);

const baseUrl = "http://127.0.0.1:8080";

const screens = [
  { file: "01-signup-login.png", title: "로그인 / 가입", url: `${baseUrl}/`, wait: 8000 },
  { file: "02-student-home.png", title: "학생 홈", mode: "hub-returning", wait: 7000 },
  { file: "03-upload.png", title: "문제 업로드", mode: "tab-upload", wait: 6000 },
  { file: "04-analysis-result.png", title: "분석 결과", mode: "analysis-weak", wait: 7000 },
  { file: "05-practice-quiz.png", title: "유사문제 훈련", mode: "practice-question", wait: 7000 },
  { file: "06-practice-wrong.png", title: "훈련 · 오답 피드백", mode: "practice-wrong", wait: 6000 },
  { file: "07-training-tab.png", title: "훈련 탭", mode: "tab-training", wait: 7000 },
  { file: "08-progress.png", title: "성장 / 진도", mode: "tab-progress", wait: 7000 },
  { file: "09-parent-home.png", title: "학부모 홈", mode: "parent-home", wait: 7000 },
  { file: "10-parent-explain.png", title: "학부모 설명", mode: "parent-explain", wait: 7000 },
];

function galleryHtml() {
  const cards = [
    { file: "00-app-icon.png", title: "00 · 앱 아이콘", icon: true },
    ...screens.map((s, i) => ({
      file: s.file,
      title: `${String(i + 1).padStart(2, "0")} · ${s.title}`,
    })),
  ];
  return `<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>우열 UI · 뉴모 글래스 공유</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: Pretendard, "Apple SD Gothic Neo", "Noto Sans KR", sans-serif;
      background: #E4E9F0; color: #4A5568; padding: 28px 16px 56px;
    }
    h1 { text-align: center; font-size: 22px; font-weight: 800; }
    .sub { text-align: center; margin: 8px 0 28px; font-size: 13px; color: #7A8496; line-height: 1.55; }
    .grid {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 18px; max-width: 1180px; margin: 0 auto;
    }
    .card {
      background: rgba(255,255,255,.45);
      border-radius: 22px; padding: 14px;
      border: 1px solid rgba(255,255,255,.75);
      box-shadow: 9px 9px 18px #C2CAD6, -9px -9px 18px #fff;
    }
    .card h2 { font-size: 14px; margin-bottom: 10px; font-weight: 800; }
    .card img { width: 100%; border-radius: 14px; display: block; background: #E4E9F0; }
    .icon-wrap { display: flex; justify-content: center; padding: 28px 0; }
    .icon-wrap img {
      width: 148px; height: 148px; border-radius: 34px; object-fit: cover;
      box-shadow: 8px 8px 16px #C2CAD6, -8px -8px 16px #fff;
    }
  </style>
</head>
<body>
  <h1>우열 · 뉴모 글래스 UI</h1>
  <p class="sub">팀 공유용 · renovation 반영본 · 2026-08-13<br>연한 회색 바닥 + 들어올린 유리 카드 + 파스텔 블루 버튼</p>
  <div class="grid">
    ${cards
      .map(
        (c) => `<div class="card"><h2>${c.title}</h2>${
          c.icon
            ? `<div class="icon-wrap"><img src="${c.file}" alt="${c.title}" /></div>`
            : `<img src="${c.file}" alt="${c.title}" />`
        }</div>`,
      )
      .join("\n")}
  </div>
</body>
</html>`;
}

async function delay(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

async function waitForFlutter(page) {
  await page.waitForFunction(
    () =>
      Boolean(
        document.querySelector("flutter-view, flt-glass-pane, canvas"),
      ),
    { timeout: 180_000 },
  );
  await delay(3000);
}

async function main() {
  mkdirSync(outDir, { recursive: true });
  mkdirSync(deskDir, { recursive: true });

  const iconSrc = join(root, "flutter_app", "assets", "brand", "app_icon.png");
  try {
    copyFileSync(iconSrc, join(outDir, "00-app-icon.png"));
    copyFileSync(iconSrc, join(deskDir, "00-app-icon.png"));
  } catch (e) {
    console.warn("icon copy skipped", e.message);
  }

  const browser = await chromium.launch({
    channel: "chrome",
    headless: false,
    args: ["--enable-webgl", "--disable-gpu-sandbox"],
  });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(180_000);

  for (const screen of screens) {
    const url = screen.mode
      ? `${baseUrl}/?store_screenshot=${encodeURIComponent(screen.mode)}`
      : screen.url;
    console.log(screen.file, url);
    await page.goto(url, { waitUntil: "load", timeout: 180_000 });
    await waitForFlutter(page);
    await delay(screen.wait);
    const dest = join(outDir, screen.file);
    await page.screenshot({ path: dest, type: "png", fullPage: false });
    copyFileSync(dest, join(deskDir, screen.file));
    console.log("  saved", dest);
  }

  await browser.close();

  const html = galleryHtml();
  writeFileSync(join(outDir, "index.html"), html);
  writeFileSync(join(deskDir, "index.html"), html);
  console.log("OUT", outDir);
  console.log("DESK", deskDir);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
