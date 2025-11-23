import { spawn } from "child_process";
import fs from "fs";
import path from "path";
import readline from "readline";
import dotenv from "dotenv";

// 環境設定
dotenv.config();
const sgfPathFromEnv = requireEnv("KATAGO_SGF_PATH");
const kataExePath    = requireEnv("KATAGO_EXE");
const kataModelPath  = requireEnv("KATAGO_MODEL_PATH");
const kataConfigPath = requireEnv("KATAGO_CONFIG_PATH");

function requireEnv(name: string): string {
    const value = process.env[name];
    if (!value) {
        throw new Error(`環境変数 ${name} が設定されていません (.env を確認してください)`);
    }
    return value;
}

// =============== 概要 ===============
// sgf/test.sgf を読み込み、ユーザーが指定した手数の局面を
// TypeScript 側で SGF をパースして GTP の play で再現し、
// lz-analyze で解析して結果を出力します（loadsgf は使用しません）。
// ====================================

// SGF の読み込みと簡易検証
const sgfPath = sgfPathFromEnv;

if (!fs.existsSync(sgfPath)) {
  console.error(`[ERROR] SGF ファイルが見つかりません: ${sgfPath}`);
  process.exit(1);
}
const sgfText = fs.readFileSync(sgfPath, "utf8");

// ===== SGF パース（最小実装：外部ライブラリ不使用） =====
type ParsedMove = { color: "b" | "w"; sgf: string }; // sgf 座標（aaなど、空ならpass）
type ParsedSgf = {
  size: number;
  komi: number;
  ab: string[]; // 置き石（黒）SGF座標配列
  aw: string[]; // 置き石（白）SGF座標配列
  moves: ParsedMove[]; // 主変化（SGF 本文の順序）
};

function parseRootNumber(tag: string, fallback: number): number {
  const m = sgfText.match(new RegExp(`${tag}\\[([^\]]*)\\]`, "i"));
  if (!m) return fallback;
  const v = Number(m[1]);
  return Number.isFinite(v) ? v : fallback;
}

function parseRootList(tag: string): string[] {
  // 複数値: AB[aa][bb] ... または 改行を含む可能性もあるため g フラグ
  const re = new RegExp(`${tag}((?:\\[[^\]]*\\])+ )?`, "ig");
  // 直接抽出のために全体から [..] を抜き出す
  const tagRe = new RegExp(`${tag}((?:\\[[^\]]*\\])+ )?`, "i");
  const tagPos = sgfText.search(new RegExp(`${tag}\\[`, "i"));
  if (tagPos < 0) return [];
  // 以降から連続する [..] を収集
  const slice = sgfText.slice(tagPos);
  const items: string[] = [];
  const bracketRe = /\[([^\]]*)\]/g;
  let m: RegExpExecArray | null;
  while ((m = bracketRe.exec(slice)) !== null) {
    // 次のタグの開始（例: AW[ や B[ など）が来るまでを想定しているが、
    // bracketRe は [..] のみを取り、次タグ検出前に break しない。
    // SGF 的に直後が別タグでも問題ないので全て集める。
    // ただし空文字もあり得る（pass など）
    items.push(m[1] || "");
    // 簡易だが、次に "A" 以外のタグが来たら中断するロジックは複雑になるため省略。
    // ここでは [..] が連続する限り収集し、別タグの [..] を拾うリスクは低いと想定。
    // （AB/AW は通常連続直後に他タグが続かない）
  }
  return items;
}

function parseMoves(): ParsedMove[] {
  const moves: ParsedMove[] = [];
  // 主変化の列を単純に本文から順に抽出（;B[..] / ;W[..]）
  const re = /;([BW])\[([^\]]*)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sgfText)) !== null) {
    const color = m[1] === "B" ? "b" : "w";
    const coord = m[2] || ""; // 空は pass
    moves.push({ color, sgf: coord });
  }
  return moves;
}

const parsed: ParsedSgf = {
  size: parseRootNumber("SZ", 19),
  komi: parseRootNumber("KM", 6.5),
  ab: parseRootList("AB"),
  aw: parseRootList("AW"),
  moves: parseMoves(),
};

const totalMoves = parsed.moves.length;

// SGF 座標(aa) -> GTP 座標(A1, I列スキップ)
function sgfToGtpCoord(sgfPoint: string, size: number): string {
  if (!sgfPoint || sgfPoint.length !== 2) return "pass"; // 空文字等は pass
  const ax = sgfPoint.charCodeAt(0) - 97; // 'a'->0
  const ay = sgfPoint.charCodeAt(1) - 97; // 'a'->0
  if (ax < 0 || ay < 0 || ax >= size || ay >= size) return "pass";
  const colIdx = ax; // 0..size-1
  const rowFromBottom = size - ay; // 1..size（SGFは上原点、GTPは下原点）
  let colCode = "A".charCodeAt(0) + colIdx;
  if (colCode >= "I".charCodeAt(0)) colCode += 1; // I をスキップ
  const col = String.fromCharCode(colCode);
  return `${col}${rowFromBottom}`;
}

// KataGo 起動（GTP）
const kata = spawn(kataExePath, [
  "gtp",
  "-model",
  kataModelPath,
  "-config",
  kataConfigPath,
]);

// 状態
let analyzing = false;
let lastInfoLine: string | null = null;
let analysisTimer: NodeJS.Timeout | null = null;
let currentMoveNumber: number = 0; // 解析対象の手数
let currentSideToMove: "b" | "w" = "b"; // 現局面の手番推定（play の総数で算出）
type Cand = {
  move: string;
  visits?: number;
  winrate?: number; // 0-100 (%)
  scoreLead?: number; // 目数推定
  pv?: string;
  lastLine?: string;
};
let candMap: Map<string, Cand> = new Map();

// IO ハンドリング
kata.stdout.on("data", (data: Buffer) => {
  const text = data.toString();
  //process.stdout.write(`[KataGo] ${text}`);
  if (analyzing) handleAnalyzeStdout(text);
});

kata.stderr.on("data", (data: Buffer) => {
  const text = data.toString();
  // 情報ログも stderr に出力されるため、ERROR と断定しない
  //process.stderr.write(`[KataGo LOG] ${text}`);
});

kata.on("close", (code) => {
  console.log(`KataGo プロセスが終了しました (code=${code}).`);
  try { rl.close(); } catch {}
  process.exit(code === null ? 1 : code);
});

// 送信ヘルパー
function send(cmd: string) {
  // play コマンドは大量に出力され視認性を下げるため、コンソールログを抑止
  if (!/^\s*play\b/i.test(cmd)) {
    console.log(">>>", cmd);
  }
  kata.stdin.write(cmd + "\n");
}

// 初期化（盤情報の初期化）。cfg 側に任せるが基本設定を送る。
setTimeout(() => {
  send(`boardsize ${parsed.size}`);
  send(`komi ${parsed.komi}`);
  send("clear_board");
  setTimeout(promptMoveNumber, 400);
}, 800);

// 入力: 解析したい手数を受け付ける
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
function promptMoveNumber() {
  if (analyzing) return;
  rl.question(`解析したい手数を入力してください (0〜${totalMoves})、qで終了: `, (ans) => {
    const s = ans.trim().toLowerCase();
    if (s === "q" || s === "quit" || s === "exit") {
      gracefulExit();
      return;
    }
    const n = Number(ans.trim());
    if (!Number.isInteger(n) || n < 0 || n > totalMoves) {
      console.log(`不正な入力です。0〜${totalMoves} の整数を入力してください。`);
      return setTimeout(promptMoveNumber, 0);
    }
    analyzeAtMove(n).catch((e) => {
      console.error("[ERROR] 解析中に例外が発生しました", e);
      analyzing = false;
      setTimeout(promptMoveNumber, 0);
    });
  });
}

// 指定手数 n の局面を KataGo にロードし、解析を実施
async function analyzeAtMove(n: number) {
  if (analyzing) return;
  console.log(`SGF を読み込み: ${path.basename(sgfPath)} / ${n} 手目の局面を設定します…`);

  // 念のため盤をクリアしてから盤情報を再設定し、置き石と着手を play で再現（loadsgf は使わない）
  send("clear_board");
  send(`boardsize ${parsed.size}`);
  send(`komi ${parsed.komi}`);
    //send(`komi 6.5`);

  // 置き石（初期石）
  if (parsed.ab.length > 0) {
    for (const p of parsed.ab) {
      const gtp = sgfToGtpCoord(p, parsed.size);
      send(`play b ${gtp}`);
    }
  }
  if (parsed.aw.length > 0) {
    for (const p of parsed.aw) {
      const gtp = sgfToGtpCoord(p, parsed.size);
      send(`play w ${gtp}`);
    }
  }

  // 主変化を n 手まで反映
  const upto = Math.max(0, Math.min(n, parsed.moves.length));
  for (let i = 0; i < upto; i++) {
    const mv = parsed.moves[i];
    const gtp = sgfToGtpCoord(mv.sgf, parsed.size);
    send(`play ${mv.color} ${gtp}`);
  }

  // 手番の推定（clear_board 後は黒番から開始。play のたびに手番が交代する前提）
  // 置き石も play で打っているため、AB/AW と適用した着手数の合計で偶奇を判定。
  currentMoveNumber = n;
  const totalPlays = parsed.ab.length + parsed.aw.length + upto;
  // 0回なら黒番、1回なら白番 ...
  currentSideToMove = totalPlays % 2 === 0 ? "b" : "w";

  // 解析開始（3秒程度）: lz-analyze は stop で停止可能
  lastInfoLine = null;
  analyzing = true;
  candMap = new Map();
  // （注）色指定は不要。現在局面の手番を自動で解析する。
  send("kata-analyze 1000");

  if (analysisTimer) clearTimeout(analysisTimer);
  analysisTimer = setTimeout(() => stopAnalysis(), 60000);
}

function handleAnalyzeStdout(text: string) {
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (/^info\b/.test(line)) {
      lastInfoLine = line.trim();
      // kata-analyze の info 行から候補情報を抽出
      const moveM = line.match(/\bmove\s+([A-Ta-t][0-9]+|pass|resign)\b/);
      if (!moveM) continue;
      const move = moveM[1].toUpperCase();

      const visitsM = line.match(/\bvisits\s+(\d+)/i);
      const winM = line.match(/\bwinrate\s+([0-9]*\.?[0-9]+)/i);
      const scoreM = line.match(/\bscoreLead\s+(-?[0-9]*\.?[0-9]+)/i);
      const pvM = line.match(/\bpv\s+(.+)$/i);

      let winratePct: number | undefined = undefined;
      if (winM) {
        const v = Number(winM[1]);
        if (Number.isFinite(v)) {
          // 0-1 の小数か 0-100 の百分率かを判定
          winratePct = v <= 1 ? v * 100 : v;
        }
      }

      const old = candMap.get(move) || { move } as Cand;
      const updated: Cand = {
        move,
        visits: visitsM ? Number(visitsM[1]) : old.visits,
        winrate: winratePct !== undefined ? winratePct : old.winrate,
        scoreLead: scoreM ? Number(scoreM[1]) : old.scoreLead,
        pv: pvM ? pvM[1].trim() : old.pv,
        lastLine: line.trim(),
      };
      candMap.set(move, updated);
    }
  }
}

function stopAnalysis() {
  if (!analyzing) return;
  send("stop");
  analyzing = false;
  if (analysisTimer) { clearTimeout(analysisTimer); analysisTimer = null; }

  // 候補手の集計からおすすめ手と勝率を日本語で要約
  const cands = Array.from(candMap.values());
  if (cands.length > 0) {
    // visits 降順、同率なら winrate 降順
    cands.sort((a, b) => (b.visits ?? -1) - (a.visits ?? -1) || (b.winrate ?? -1) - (a.winrate ?? -1));
    const best = cands[0];
    const win = best.winrate ?? NaN;
    const score = best.scoreLead;

    // 表示用フォーマット
    function fmt(num: number | undefined, digits = 1, suffix = ""): string {
      if (num === undefined || !Number.isFinite(num)) return "-";
      return `${num.toFixed(digits)}${suffix}`;
    }

    // 手番表記
    const sideLabel = currentSideToMove === "b" ? "黒番" : "白番";

    // 黒番・白番の勝率を算出（win は手番側の勝率と仮定）
    let blackWinPct: number | undefined;
    let whiteWinPct: number | undefined;
    if (Number.isFinite(win)) {
      if (currentSideToMove === "b") {
        blackWinPct = win;
        whiteWinPct = 100 - (win as number);
      } else {
        whiteWinPct = win;
        blackWinPct = 100 - (win as number);
      }
    }

    // 評価（3段階）：最善/本手/悪い手
    const topWin = best.winrate ?? NaN;
    function grade(c: typeof best, index: number): "最善" | "本手" | "悪い手" | "評価不明" {
      if (index === 0) return "最善";
      if (c.winrate === undefined || !Number.isFinite(topWin) || !Number.isFinite(c.winrate)) return "評価不明";
      const diff = (topWin as number) - (c.winrate as number);
      return diff <= 2.0 ? "本手" : "悪い手"; // トップとの差が2.0%以内なら本手、それ以外は悪い手
    }

    console.log("\n===== 解析結果 =====");
    // おすすめの手（第1〜第3候補）
    const topN = cands.slice(0, 3);
    console.log(`おすすめの手（手番: ${sideLabel}）`);
    topN.forEach((c, i) => {
      const label = ["第1候補", "第2候補", "第3候補"][i] || `第${i + 1}候補`;
      console.log(`${label}: ${c.move} / 勝率: ${fmt(c.winrate, 1, "%")} / 評価: ${grade(c, i)}`);
    });

    // 勝率の表示（最有力候補に基づく）
    console.log(`勝率: 黒番 ${fmt(blackWinPct, 1, "%")}, 白番 ${fmt(whiteWinPct, 1, "%")}`);
    if (score !== undefined) console.log(`地合い差: ${fmt(score, 2, "目")}`);
    console.log("========================================\n");
  } else if (lastInfoLine) {
    console.log("\n===== 解析結果 (最後に受信した info 行) =====");
    console.log(lastInfoLine);
    console.log("========================================\n");
  } else {
    console.log("解析情報が取得できませんでした。config で kata-analyze が無効の可能性があります。");
  }
  setTimeout(promptMoveNumber, 0);
}

function gracefulExit() {
  console.log("終了要求を受け取りました。KataGo を終了します…");
  try { if (analyzing) send("stop"); } catch {}
  try { send("quit"); } catch {}
  try { rl.close(); } catch {}
  setTimeout(() => process.exit(0), 300);
}

process.on("SIGINT", () => {
  console.log("\n[CTRL+C]");
  gracefulExit();
});
