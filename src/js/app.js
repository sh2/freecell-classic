/* =========================================================
 * アプリケーション層 (ゲーム開始・モデルと View の調停・タイマー)
 * モデル操作後の副作用順(タイマー開始 → 描画 → 勝利処理)を管理する。
 * 現在時刻・interval・乱数は deps で差し替え可能(テストでは fake を注入)。
 * 既定値にはブラウザーの Date.now / setInterval / clearInterval /
 * Math.random を使用する。
 * ========================================================= */

import { NUM_CASCADES, NUM_FREE, NUM_HOME, MAX_GAME_NUMBER } from "./constants.js";
import { dealGame } from "./deal.js";
import * as rules from "./rules.js";
import * as gameState from "./game-state.js";
import { sendAnalyticsBeacon } from "./analytics-beacon.js";

/** アプリを生成する。view は必須、deps はテスト用の差し替え依存 */
export function createApp({ view, deps = {}, onStartGame = () => {} }) {
  const now = deps.now ?? (() => Date.now());
  const setIntervalFn = deps.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const clearIntervalFn = deps.clearInterval ?? ((handle) => clearInterval(handle));
  const random = deps.random ?? (() => Math.random());
  const sendBeacon = deps.sendBeacon ?? sendAnalyticsBeacon;

  let state = null; // ゲーム状態(状態遷移層 game-state.js が所有・更新する)
  let timerStart = null; // タイマー状態(ゲーム状態には含めない)
  let timerHandle = null;
  let interactions = null; // mount() で登録される入力層
  let autoMoveEnabled = true; // 成功手の直後に安全なカードを自動でホームへ送るか
  let autoSolving = false; // 自動解答中は手動操作をブロックする
  let clearBeaconSent = false;

  /* ---------------- タイマー ---------------- */

  /** 1〜MAX_GAME_NUMBER の範囲でランダムなゲーム番号を生成 */
  function randomGameNumber() {
    return 1 + Math.floor(random() * MAX_GAME_NUMBER);
  }

  /** 経過秒数から "M:SS" 形式の文字列を生成する */
  function formatTime(totalSec) {
    return `${Math.floor(totalSec / 60)}:${String(totalSec % 60).padStart(2, "0")}`;
  }

  /** タイマー状態から経過時間の "M:SS" 文字列を生成する(表示・勝利メッセージ用) */
  function formatElapsedTime() {
    if (!timerStart) {
      return "0:00";
    }
    const totalSec = Math.floor((now() - timerStart) / 1000);
    return formatTime(totalSec);
  }

  function updateTimerLabel() {
    view.setTimerLabel(formatElapsedTime());
  }

  function startTimerIfNeeded() {
    if (!timerStart && !state.won) {
      timerStart = now();
      timerHandle = setIntervalFn(updateTimerLabel, 500);
    }
  }

  /** interval を止めてタイマー状態を初期化する */
  function stopTimer() {
    if (timerHandle) {
      clearIntervalFn(timerHandle);
    }
    timerHandle = null;
    timerStart = null;
  }

  /* ---------------- モデル操作後の副作用 ---------------- */

  /** 着地エフェクト用に、移動先ゾーンと着地カードの情報をまとめる */
  function landingInfoFor(zone, card) {
    if (!card || !zone) {
      return null;
    }
    return { zone, cardId: card.id, rank: card.rank, suit: card.suit };
  }

  /** 成功手の共通副作用: lastClick リセット → タイマー開始 → 描画 → 着地エフェクト → 勝利・詰み処理 */
  function onMoveSucceeded(landing = null) {
    if (interactions) {
      interactions.resetLastClick();
      interactions.cancelDrag(false);
    }
    startTimerIfNeeded();
    view.render(state);
    if (landing !== null && typeof view.playLandingEffects === "function") {
      // 飛行アニメーションがある場合は着地後に発火する(無ければ即時)
      view.runAfterAnimations(() => {
        view.playLandingEffects(landing);
      });
    }
    checkWin();
    checkStuck();
  }

  /** 自動ホーム送りを 1 枚ずつ「描画 → 飛行」の連鎖で進める。
   *  移動元の矩形は前の描画が終わった DOM から、その段で動くカードだけを
   *  毎回収集する。状態を進めても DOM はまだ前の描画のままなので、
   *  移動後(描画前)に測れば前の位置が取れる。フリーセル経由の
   *  2 段階移動(例: ♠2 をフリーセルへ → 露出した ♠1 をホームへ → ♠2 を
   *  フリーセルからホームへ)でも、2 回目の移動が正しい位置から飛ぶ */
  function chainAutoNext() {
    const card = gameState.autoMoveOne(state);
    if (!card) {
      return;
    }
    // 全カードではなく、この段で動くカードの矩形だけを実測する
    const origins = view.getCardRects([card.id]);
    // 飛行が走らない環境でもアニメーション時と同じ間隔で次段へ進む
    view.setNextRenderAnimation([{ cardIds: [card.id], origins }], { pace: true });
    onMoveSucceeded(landingInfoFor("home", card));
    view.runAfterAnimations(chainAutoNext);
  }

  /** 手動移動の描画・飛行を開始し、完了後に自動ホーム送りを連鎖させる */
  function commitMove(manualSteps, landing = null) {
    view.setNextRenderAnimation(manualSteps);
    onMoveSucceeded(landing);
    if (autoMoveEnabled) {
      view.runAfterAnimations(chainAutoNext);
    }
  }

  /** 移動を試みる。成功時は {ok:true}、失敗時は {ok:false, reason}。
   *  opts.fromDrag が true のときは移動元をドラッグレイヤーの現在位置とする */
  function attemptMove(from, destZone, destIndex, opts = {}) {
    if (autoSolving) {
      return { ok: false, reason: "auto-solving" };
    }
    // ヒントのハイライトは手動操作で消す
    if (view.clearHint) {
      view.clearHint();
    }
    // 移動後の state ではカードが from に残らないため、移動前にカード群を控える
    const group = gameState.groupFrom(state, from);
    const groupIds = group.map((c) => c.id);
    const res = gameState.attemptMove(state, from, destZone, destIndex);
    if (res.ok) {
      // 移動前の DOM はまだ古い位置にあるため、成功が確定してから矩形を取得できる
      const origins = opts.fromDrag ? view.getDragCardRects() : view.getCardRects(groupIds);
      commitMove([{ cardIds: groupIds, origins }], landingInfoFor(destZone, group[0]));
    }
    return res;
  }

  /** 解答再生用に1手ずつアニメーション付きで適用する。成功時は飛行を予約して描画する */
  function applyMoveAnimated(from, destZone, destIndex) {
    const group = gameState.groupFrom(state, from);
    const groupIds = group.map((c) => c.id);
    const res = gameState.attemptMove(state, from, destZone, destIndex);
    if (res.ok) {
      const origins = view.getCardRects(groupIds);
      // 自動解答の再生も、飛行が走らない環境では本来の飛行時間を待つ
      view.setNextRenderAnimation([{ cardIds: groupIds, origins }], { pace: true });
      onMoveSucceeded(landingInfoFor(destZone, group[0]));
    }
    return res;
  }

  function isAutoSolving() {
    return autoSolving;
  }

  function setAutoSolving(solving) {
    if (solving && interactions) {
      interactions.cancelDrag();
    }
    autoSolving = solving;
    view.setAutoSolving(solving);
    // ヒントのハイライトは自動解答開始時に消す
    if (solving && view.clearHint) {
      view.clearHint();
    }
  }

  function undo() {
    if (autoSolving) {
      return;
    }
    if (view.clearHint) {
      view.clearHint();
    }
    // クリア済みのゲームは元に戻さない(戻しても won が残り操作不可になるため)
    if (state.won) {
      return;
    }
    if (gameState.undo(state)) {
      if (interactions) {
        interactions.cancelDrag(false);
      }
      view.hideOverlay();
      view.render(state);
    }
  }

  /** 自動移動ボタン(手動)。送れるカードが無ければトーストを出す */
  function autoMoveHome() {
    if (autoSolving) {
      return false;
    }
    if (!gameState.hasAutoMove(state)) {
      view.showToast("ホームへ移動できるカードはありません");
      return false;
    }
    if (view.clearHint) {
      view.clearHint();
    }
    chainAutoNext();
    return true;
  }

  /** 「自動でホームへ送る」のオン/オフを切り替える(トグルとテスト API の両方から使う) */
  function setAutoMoveEnabled(enabled) {
    autoMoveEnabled = enabled;
    if (typeof document !== "undefined") {
      const toggle = document.getElementById("auto-move-toggle");
      if (toggle) {
        toggle.checked = enabled;
      }
    }
  }

  function getAutoMoveEnabled() {
    return autoMoveEnabled;
  }

  /** カード移動アニメーションの有効/無効を切り替える(テスト API 用) */
  function setAnimationsEnabled(enabled) {
    view.setAnimationsEnabled(enabled);
  }

  /** ダブルクリック時の自動移動。移動できたら true を返す */
  function dblClickAutoMove(loc) {
    if (autoSolving) {
      return false;
    }
    // 移動前のカード矩形(アニメーションの移動元)。groupFrom は先頭 1 枚のみ返す
    const dblGroup = gameState.groupFrom(state, loc);
    const dblCardIds = dblGroup.map((c) => c.id);
    const dblCard = dblGroup[0];
    const dblOrigins = view.getCardRects(dblCardIds);
    const moved = gameState.dblClickAutoMove(state, loc);
    if (!moved) {
      return false;
    }
    if (view.clearHint) {
      view.clearHint();
    }
    const movedToHome = state.foundations.some((pile) => pile.some((card) => card.id === dblCardIds[0]));
    const movedToFree = state.freeCells.some((card) => card && card.id === dblCardIds[0]);
    const destZone = movedToHome ? "home" : movedToFree ? "free" : null;
    commitMove([{ cardIds: dblCardIds, origins: dblOrigins }], landingInfoFor(destZone, dblCard));
    return true;
  }

  /* ---------------- 勝利判定・ゲーム開始 ---------------- */

  function checkWin() {
    if (!gameState.checkWin(state)) {
      return;
    }
    if (!clearBeaconSent) {
      clearBeaconSent = true;
      try {
        sendBeacon("clear");
      } catch {
        // 集計の失敗は勝利処理を妨げない。
      }
    }
    // 経過時間の最終表示は timerStart を残したまま行う
    if (timerHandle) {
      clearIntervalFn(timerHandle);
      timerHandle = null;
    }
    updateTimerLabel();
    // DOM の時刻テキストは読まず、タイマー状態から経過時間を生成して渡す。
    // カスケードが使える場合は完了後にオーバーレイを出す(順序だけを変える)。
    const showWinOverlay = () => {
      view.showWin(state.gameNumber, state.moveCount, formatElapsedTime());
    };
    if (
      typeof view.startVictoryCascade === "function" &&
      view.startVictoryCascade(state, showWinOverlay)
    ) {
      return;
    }
    showWinOverlay();
  }

  /** 詰み判定。詰んでいれば詰みオーバーレイを表示する(タイマーは止めない) */
  function checkStuck() {
    if (gameState.checkStuck(state)) {
      view.showStuck();
    }
  }

  function resetTimerAndOverlay() {
    stopTimer();
    updateTimerLabel();
    view.hideOverlay();
  }

  function startGame(num) {
    onStartGame();
    if (interactions) {
      interactions.cancelDrag(false);
    }
    state = gameState.createState(num, dealGame(num));
    clearBeaconSent = false;
    const seedInput = view.seedInput();
    if (seedInput) {
      seedInput.value = num;
    }
    resetTimerAndOverlay();
    view.render(state);
    if (typeof view.startDealAnimation === "function") {
      view.startDealAnimation(state);
    }
  }

  function newGameFromInput() {
    const input = view.seedInput();
    if (!input) {
      startGame(randomGameNumber());
      return;
    }
    const num = gameState.normalizeGameNumber(input.value);
    startGame(num ?? randomGameNumber()); // 無効な入力はランダム番号で開始
  }

  function newRandomGame() {
    startGame(randomGameNumber());
  }

  /** やり直し: 同じ gameNumber で再スタート(startGame が won フラグも降ろす) */
  function restartGame() {
    startGame(state.gameNumber);
  }

  /** やり直しに確認ダイアログが必要か。
   *  Undo 履歴(= 復元できない進行)があり、勝利済みでない場合のみ確認する。
   *  勝利後は失うものがないため確認しない */
  function needsRestartConfirm() {
    return state.historyStack.length > 0 && !state.won;
  }

  function getState() {
    return state;
  }

  /* ---------------- イベント登録 ---------------- */

  /** main.js から呼ばれる。入力層と DOM イベントを配線し、初期ゲームを開始する */
  function mount(input) {
    interactions = input;

    // 配布中の最初のポインタ / キー入力はスキップだけに使い、同じ入力で
    // 盤面操作やボタン操作が走らないよう capture 段階で止める。
    // スキップ後の click / keyup も 1 回だけ握りつぶす。
    let dealClickGuard = false;
    let dealKeyupGuard = false;
    let dealGuardTimer = null;

    function skipDealFromInput() {
      if (typeof view.isDealActive !== "function" || !view.isDealActive()) {
        return false;
      }
      view.skipDeal();
      return true;
    }

    function armClickGuard() {
      dealClickGuard = true;
      if (dealGuardTimer !== null) {
        clearTimeout(dealGuardTimer);
      }
      dealGuardTimer = setTimeout(() => {
        dealClickGuard = false;
        dealGuardTimer = null;
      }, 600);
    }

    document.addEventListener(
      "pointerdown",
      (e) => {
        if (!skipDealFromInput()) {
          return;
        }
        armClickGuard();
        e.preventDefault();
        e.stopImmediatePropagation();
      },
      true
    );
    document.addEventListener(
      "click",
      (e) => {
        if (!dealClickGuard) {
          return;
        }
        dealClickGuard = false;
        if (dealGuardTimer !== null) {
          clearTimeout(dealGuardTimer);
          dealGuardTimer = null;
        }
        e.preventDefault();
        e.stopImmediatePropagation();
      },
      true
    );
    document.addEventListener(
      "keydown",
      (e) => {
        if (!skipDealFromInput()) {
          return;
        }
        dealKeyupGuard = true;
        e.preventDefault();
        e.stopImmediatePropagation();
      },
      true
    );
    document.addEventListener(
      "keyup",
      (e) => {
        if (!dealKeyupGuard) {
          return;
        }
        dealKeyupGuard = false;
        e.preventDefault();
        e.stopImmediatePropagation();
      },
      true
    );

    document.getElementById("new-game-btn").addEventListener("click", newRandomGame);
    document.getElementById("start-game-btn").addEventListener("click", newGameFromInput);
    document.getElementById("overlay-new-game").addEventListener("click", newRandomGame);
    document.getElementById("overlay-undo").addEventListener("click", undo);
    // やり直しボタンは main.js が確認ダイアログ経由で restartGame() を呼ぶ
    document.getElementById("undo-btn").addEventListener("click", undo);
    document.getElementById("auto-move-btn").addEventListener("click", autoMoveHome);

    const autoMoveToggle = document.getElementById("auto-move-toggle");
    if (autoMoveToggle) {
      autoMoveToggle.checked = autoMoveEnabled;
      autoMoveToggle.addEventListener("change", () => {
        autoMoveEnabled = autoMoveToggle.checked;
      });
    }

    const seedInput = view.seedInput();
    seedInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        newGameFromInput();
      }
    });

    const game = document.getElementById("game");
    game.addEventListener("pointerdown", interactions.handlePointerDown);
    document.addEventListener("pointermove", interactions.handlePointerMove);
    document.addEventListener("pointerup", interactions.handlePointerUp);
    document.addEventListener("pointercancel", interactions.handlePointerCancel);

    // オーバーレイ: カード外クリックで閉じる(盤面を眺められるように)
    view.overlayEl().addEventListener("click", (e) => {
      if (e.target.id === "overlay") {
        view.hideOverlay();
      }
    });

    document.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        undo();
      } else if (e.key === "Escape") {
        state.selected = null;
        view.render(state);
      }
    });

    let resizeHandle = null;
    window.addEventListener("resize", () => {
      if (resizeHandle) {
        clearTimeout(resizeHandle);
      }
      resizeHandle = setTimeout(() => view.render(state), 100);
    });

    view.buildBoard();
    // 最初のゲームはランダム番号で開始する(startGame が seedInput.value を設定する)
    startGame(randomGameNumber());
    // ヒントは選択変更で消えるように、render 後に委譲
  }

  /* =========================================================
   * E2E テスト用の公開 API (移行期間の暫定インターフェース)
   * - 内部配列の可変参照は返さない(スナップショットはカード id で返す)。
   * - fixture はカードの一意性と各ゾーンの形式を検証してから適用する。
   * - この API は main.js 経由でのみ利用でき、window へは公開しない。
   * ========================================================= */

  /** カード id として有効か(0〜51 の整数) */
  function isCardId(value) {
    return Number.isInteger(value) && value >= 0 && value < 52;
  }

  /** board fixture を検証する。問題があればエラーメッセージ文字列、なければ null */
  function validateBoard(board) {
    if (board === null || typeof board !== "object" || Array.isArray(board)) {
      return "board はオブジェクトでなければなりません";
    }
    const seen = new Set();
    const addCard = (label, id) => {
      if (!isCardId(id)) {
        return `${label} に不正なカード id があります: ${String(id)}`;
      }
      if (seen.has(id)) {
        return `カード id ${id} が重複しています`;
      }
      seen.add(id);
      return null;
    };
    if (board.cascades !== undefined) {
      if (!Array.isArray(board.cascades)) {
        return "cascades は配列でなければなりません";
      }
      if (board.cascades.length > NUM_CASCADES) {
        return `cascades は ${NUM_CASCADES} 列以下でなければなりません`;
      }
      for (let i = 0; i < board.cascades.length; i++) {
        const pile = board.cascades[i];
        if (!Array.isArray(pile)) {
          return `cascades[${i}] は配列でなければなりません`;
        }
        for (const id of pile) {
          const err = addCard(`cascades[${i}]`, id);
          if (err) {
            return err;
          }
        }
      }
    }
    if (board.freeCells !== undefined) {
      if (!Array.isArray(board.freeCells)) {
        return "freeCells は配列でなければなりません";
      }
      if (board.freeCells.length > NUM_FREE) {
        return `freeCells は ${NUM_FREE} 個以下でなければなりません`;
      }
      for (let i = 0; i < board.freeCells.length; i++) {
        const id = board.freeCells[i];
        if (id === null) {
          continue;
        }
        const err = addCard(`freeCells[${i}]`, id);
        if (err) {
          return err;
        }
      }
    }
    if (board.foundations !== undefined) {
      if (!Array.isArray(board.foundations)) {
        return "foundations は配列でなければなりません";
      }
      if (board.foundations.length > NUM_HOME) {
        return `foundations は ${NUM_HOME} 個以下でなければなりません`;
      }
      for (let i = 0; i < board.foundations.length; i++) {
        const pile = board.foundations[i];
        if (!Array.isArray(pile)) {
          return `foundations[${i}] は配列でなければなりません`;
        }
        for (const id of pile) {
          const err = addCard(`foundations[${i}]`, id);
          if (err) {
            return err;
          }
        }
      }
    }
    if (board.moveCount !== undefined && (!Number.isInteger(board.moveCount) || board.moveCount < 0)) {
      return "moveCount は 0 以上の整数でなければなりません";
    }
    return null;
  }

  /** E2E テスト用の読み取り専用スナップショット。内部配列の可変参照は返さない */
  function snapshot() {
    return {
      gameNumber: state.gameNumber,
      cascades: state.cascades.map((pile) => pile.map((card) => card.id)),
      freeCells: state.freeCells.map((card) => (card ? card.id : null)),
      foundations: state.foundations.map((pile) => pile.map((card) => card.id)),
      moveCount: state.moveCount,
      historyLength: state.historyStack.length,
      selected: state.selected
        ? { zone: state.selected.zone, index: state.selected.index, cardIndex: state.selected.cardIndex ?? null }
        : null,
      won: state.won,
      stuck: state.stuck,
      timerRunning: timerStart !== null && timerHandle !== null && !state.won,
    };
  }

  /** 盤面 fixture を検証して適用する(E2E テスト専用) */
  function setBoard(board) {
    const err = validateBoard(board);
    if (err) {
      throw new Error(`setBoard: ${err}`);
    }
    if (interactions) {
      interactions.cancelDrag(false);
    }
    const card = (id) => ({ suit: id % 4, rank: Math.floor(id / 4) + 1, id });
    state.cascades = Array.from({ length: NUM_CASCADES }, (_, i) => (board.cascades?.[i] ?? []).map(card));
    state.freeCells = Array.from({ length: NUM_FREE }, (_, i) => {
      const id = board.freeCells?.[i] ?? null;
      return id === null ? null : card(id);
    });
    state.foundations = Array.from({ length: NUM_HOME }, (_, i) => (board.foundations?.[i] ?? []).map(card));
    state.moveCount = board.moveCount ?? 0;
    state.historyStack = [];
    state.selected = null;
    state.won = false;
    state.stuck = false;
    view.render(state);
  }

  /** 全カードをホームに揃えた勝利盤面にして checkWin() まで実行する */
  function setWinBoard(moveCount = 52) {
    const foundations = [];
    for (let s = 0; s < NUM_HOME; s++) {
      const pile = [];
      for (let r = 1; r <= 13; r++) {
        pile.push((r - 1) * 4 + s);
      }
      foundations.push(pile);
    }
    setBoard({
      cascades: Array.from({ length: NUM_CASCADES }, () => []),
      freeCells: Array(NUM_FREE).fill(null),
      foundations,
      moveCount,
    });
    checkWin();
  }

  /** 現在の状態から移動可能枚数を求める(引数は従来互換) */
  function maxMovable(destCascadeIndex) {
    return rules.maxMovable(state.freeCells, state.cascades, destCascadeIndex);
  }

  return {
    mount,
    getState,
    attemptMove,
    applyMoveAnimated,
    isAutoSolving,
    setAutoSolving,
    undo,
    autoMoveHome,
    dblClickAutoMove,
    setAutoMoveEnabled,
    getAutoMoveEnabled,
    setAnimationsEnabled,
    startGame,
    restartGame,
    needsRestartConfirm,
    newGameFromInput,
    snapshot,
    maxMovable,
    setBoard,
    setWinBoard,
  };
}
