/* =========================================================
 * エントリポイント (唯一の HTML エントリ)
 * view / app / interactions を配線し、初期化を 1 回だけ行う。
 *
 * E2E テストは同じ URL の main.js を dynamic import するため、
 * モジュールキャッシュが働き init() は二重実行されない。
 * テスト API はここから公開する(window へは公開しない)。
 * ========================================================= */

import { createView } from "./view.js";
import { createApp } from "./app.js";
import { createInteractions } from "./interactions.js";
import { createSolverClient } from "./solver-client.js";
import { sendAnalyticsBeacon } from "./analytics-beacon.js";

let appInstance = null;
let solverClient = null;

/** 本番サイトでのみ Service Worker を登録する(集計ビーコンと同じゲート)。 */
function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) {
    return;
  }
  if (location.hostname !== "sh2.github.io") {
    return;
  }
  const register = () => {
    navigator.serviceWorker
      .register("./sw.js", { scope: "./", updateViaCache: "none" })
      .catch(() => {});
  };
  if (document.readyState === "complete") {
    register();
  } else {
    window.addEventListener("load", register, { once: true });
  }
}

export function init() {
  sendAnalyticsBeacon("view");
  registerServiceWorker();
  const view = createView();
  // 解法キャッシュは盤面照合に任せ、同一盤面のリスタートでは再利用する。
  const clearSolutionOnNewGame = () => {
    solverClient.cancel();
    solverClient.cancelAutoSolve();
    const t = document.getElementById("auto-solve-toggle");
    if (t) {
      t.checked = false;
    }
    app.setAutoSolving(false);
    if (view.clearHint) {
      view.clearHint();
    }
  };
  const app = createApp({ view, onStartGame: clearSolutionOnNewGame });
  const interactions = createInteractions({ view, app });
  solverClient = createSolverClient({ app, view });
  app.mount(interactions);
  appInstance = app;

  document.getElementById("hint-btn").addEventListener("click", () => {
    solverClient.requestSolution({ autoPlay: false });
  });
  const autoToggle = document.getElementById("auto-solve-toggle");
  if (autoToggle) {
    autoToggle.addEventListener("change", () => {
      if (autoToggle.checked) {
        solverClient.requestSolution({ autoPlay: true });
      } else {
        solverClient.cancelAutoSolve();
      }
    });
  }
  // やり直し確認ダイアログのボタンと背景クリック
  document.getElementById("confirm-ok-btn").addEventListener("click", () => {
    view.resolveConfirmDialog(true);
  });
  document.getElementById("confirm-cancel-btn").addEventListener("click", () => {
    view.resolveConfirmDialog(false);
  });
  document.getElementById("confirm-dialog").addEventListener("click", (e) => {
    if (e.target.id === "confirm-dialog") {
      view.resolveConfirmDialog(false);
    }
  });

  // やり直し: 進行があるときだけ確認ダイアログを挟む(キャンセルなら盤面維持)。
  // 実行時は新規ゲーム系と同じ後始末をしてから同じ番号で再スタートする
  const requestRestart = () => {
    const doRestart = () => {
      app.restartGame();
    };
    if (app.needsRestartConfirm()) {
      view.showConfirmRestart().then((ok) => {
        if (ok) {
          doRestart();
        }
      });
    } else {
      doRestart();
    }
  };
  document.getElementById("restart-btn").addEventListener("click", requestRestart);
}

/** E2E テスト用の公開 API。init() 後にのみ利用できる */
export function getTestApi() {
  if (!appInstance) {
    throw new Error("getTestApi: init() がまだ呼ばれていません");
  }
  return {
    startGame: appInstance.startGame,
    snapshot: appInstance.snapshot,
    maxMovable: appInstance.maxMovable,
    setBoard: appInstance.setBoard,
    setWinBoard: appInstance.setWinBoard,
    setAutoMoveEnabled: appInstance.setAutoMoveEnabled,
    setAnimationsEnabled: appInstance.setAnimationsEnabled,
    /** 解法キャッシュの状態取得。{ active, remainingMoves } を返す */
    solverCacheInfo: () => solverClient.getCacheInfo(),
  };
}

init();
