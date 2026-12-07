/* 参加者画面 */
(() => {
    "use strict";

    const { api, escapeHtml, label, rankParticipants, ordinalRank, selectionKey, formatSelectionText, rankModeLabel } = window.GameUI;
    const socket = io();
    const $ = (id) => document.getElementById(id);

    let roomCode = "";
    let participantNumber = "";
    let participantName = "";
    let state = null;
    let selectedChoice = 0;
    let selectedChoices = [];
    let activeRankSlot = 0;
    let myBetSummary = null;
    let betSending = false;
    let previousState = null;
    let overlayTimer = null;
    let countdownTimer = null;
    let countdownAnimationEndsAt = 0;
    let lastLiveAnnouncementRevealCount = 0;
    let liveAnnouncementSpotlight = null;

    initialize();

    function initialize() {
        const roomFromUrl = new URLSearchParams(location.search).get("room");
        if (roomFromUrl) {
            roomCode = roomFromUrl.trim().toUpperCase();
            $("roomCode").value = roomCode;
            participantNumber = localStorage.getItem(`number:${roomCode}`) || "";
            participantName = localStorage.getItem(`name:${roomCode}`) || "";
            $("participantNumber").value = participantNumber;
            $("name").value = participantName;
        }

        bindSocketEvents();
        bindControls();
    }

    function bindControls() {
        $("joinBtn")?.addEventListener("click", joinRoom);
        $("showLoginBtn")?.addEventListener("click", showLogin);
        $("betBtn")?.addEventListener("click", placeBet);
        $("amountDown10")?.addEventListener("click", () => changeAmount(-10));
        $("amountDown5")?.addEventListener("click", () => changeAmount(-5));
        $("amountUp5")?.addEventListener("click", () => changeAmount(5));
        $("amountUp10")?.addEventListener("click", () => changeAmount(10));
    }

    function bindSocketEvents() {
        socket.on("connect", () => {
            $("connection").textContent = "● 接続済み";
            subscribeRoom();
        });

        socket.on("disconnect", () => {
            $("connection").textContent = "再接続中...";
        });

        socket.on("state", (newState) => {
            previousState = state;
            state = newState;
            syncSelectionState(previousState, state);
            playStateTransition(previousState, state);
            // サーバーから状態が届いても、ベット要求の応答前に
            // 送信ロックを解除しない（二重送信防止）。
            if (!$("game").classList.contains("hidden")) render();
        });

        socket.on("roomError", (result) => {
            const message = result?.error || "ルーム情報を取得できませんでした。";
            $("loginMessage").textContent = message;
            $("message").textContent = message;
        });
    }

    function subscribeRoom() {
        if (roomCode && socket.connected) {
            socket.emit("subscribe", { roomCode });
        }
    }

    async function joinRoom() {
        try {
            roomCode = $("roomCode").value.trim().toUpperCase();
            participantName = $("name").value.trim();
            const numberInput = $("participantNumber").value.trim();

            if (!roomCode) throw new Error("ルームIDを入力してください。");
            if (!participantName) throw new Error("名前を入力してください。");

            const result = await api(`/api/rooms/${encodeURIComponent(roomCode)}/join`, {
                method: "POST",
                body: JSON.stringify({
                    participantNumber: numberInput,
                    name: participantName
                })
            });

            participantNumber = String(result.participantNumber);
            state = result.state;
            syncSelectionState(null, state);

            localStorage.setItem(`number:${roomCode}`, participantNumber);
            localStorage.setItem(`name:${roomCode}`, participantName);
            $("participantNumber").value = participantNumber;

            const url = new URL(location.href);
            url.searchParams.set("room", roomCode);
            history.replaceState(null, "", url);

            $("login").classList.add("hidden");
            $("game").classList.remove("hidden");
            $("loginMessage").textContent = "";
            $("message").textContent = numberInput
                ? "再ログインしました。"
                : "新規ログインしました。";

            subscribeRoom();
            render();
        } catch (error) {
            $("loginMessage").textContent = error.message || "ログインに失敗しました。";
        }
    }

    function showLogin() {
        $("game").classList.add("hidden");
        $("login").classList.remove("hidden");
    }

    function render() {
        if (!state) return;

        const participant = (state.participants || []).find(
            item => String(item.number) === String(participantNumber)
        );

        $("status").textContent = label(state.status);
        $("balance").textContent = participant
            ? `${Number(participant.points || 0).toLocaleString()} pt`
            : "";
        // 参加者情報は「名前 → 参加者番号 → ルームID」の順で表示する。
        $("assignedName").textContent = `名前: ${participantName}`;
        $("assignedNumber").textContent = `参加者番号: ${participantNumber}`;
        $("assignedRoomCode").textContent = `ルームID: ${roomCode}`;
        $("meta").textContent = `${state.round}/${state.config?.rounds ?? "-"} ラウンド`;

        const waitingFinal = state.status === "FINAL_WAITING";
        const announcing = state.status === "ANNOUNCING";
        const publishedFinal = state.status === "FINISHED";
        $("gameMainCard")?.classList.toggle("hidden", waitingFinal || announcing || publishedFinal);
        $("showLoginBtn")?.classList.toggle("hidden", waitingFinal || announcing || publishedFinal);
        $("finalWaiting")?.classList.toggle("hidden", !waitingFinal);
        $("liveAnnouncement")?.classList.toggle("hidden", !announcing);
        $("finalResults")?.classList.toggle("hidden", !publishedFinal);
        if (waitingFinal) showFinalWaiting();
        if (announcing) renderLiveAnnouncement();
        if (publishedFinal) renderFinalResults();

        renderCarryoverNotice();
        renderQuestion();
        renderChoices();
        renderMyBetSummary();
        renderBetControls();
        renderMessage();
        renderBettingCountdown();
    }

    function syncSelectionState(previous, current) {
        if (!current) return;
        const rankCount = Math.max(1, Number(current.rankCount) || 1);
        const choicesLen = (current.questionChoices || []).length;
        const prevRankCount = Math.max(1, Number(previous?.rankCount) || 1);

        if (!previous || previous.round !== current.round || current.status === "QUESTION_READY" || prevRankCount !== rankCount) {
            selectedChoice = 0;
            selectedChoices = Array(rankCount).fill(null);
            activeRankSlot = 0;
        } else {
            if (!Number.isInteger(selectedChoice) || selectedChoice < 0 || selectedChoice >= choicesLen) {
                selectedChoice = 0;
            }
            if (!Array.isArray(selectedChoices) || selectedChoices.length !== rankCount) {
                selectedChoices = Array(rankCount).fill(null);
                activeRankSlot = 0;
            } else {
                selectedChoices = selectedChoices.map(idx =>
                    Number.isInteger(idx) && idx >= 0 && idx < choicesLen ? idx : null
                );
                if (!Number.isInteger(activeRankSlot) || activeRankSlot < 0 || activeRankSlot >= rankCount) {
                    activeRankSlot = 0;
                }
            }
        }

        if (!previous || previous.round !== current.round) {
            myBetSummary = null;
        }
    }

    function renderQuestion() {
        const visible = state.status !== "LOBBY";
        // 参加者画面では解答形式・選択方式・被ベットボーナスの説明バッジを表示しない。
        const badges = $("questionBadges");
        if (badges) {
            badges.innerHTML = "";
            badges.classList.add("hidden");
        }

        $("question").textContent = visible
            ? (state.question || "")
            : "ゲーム開始までお待ちください。";

        const choices = state.questionChoices || [];
        $("questionChoices").classList.toggle("compact-list", choices.length > 6);
        $("questionChoices").innerHTML = visible
            ? choices.map(choice => `<li>${escapeHtml(choice)}</li>`).join("")
            : "";
    }

    function renderChoices() {
        const choices = state.questionChoices || [];
        const rankCount = Math.max(1, Number(state.rankCount) || 1);
        const canSelect = ["BETTING", "BETTING_CLOSING"].includes(state.status);
        const rankSlotsBox = $("rankSlotsBox");
        const rankedOddsBox = $("rankedOddsBox");

        if (state.status === "LOBBY") {
            rankSlotsBox?.classList.add("hidden");
            if (rankSlotsBox) rankSlotsBox.innerHTML = "";
            rankedOddsBox?.classList.add("hidden");
            if (rankedOddsBox) rankedOddsBox.innerHTML = "";
            $("choicesBox").innerHTML = "";
            return;
        }

        if (rankCount === 1) {
            rankSlotsBox?.classList.add("hidden");
            if (rankSlotsBox) rankSlotsBox.innerHTML = "";
            rankedOddsBox?.classList.add("hidden");
            if (rankedOddsBox) rankedOddsBox.innerHTML = "";

            const emptyNotice = state.choiceSource === "participants" && choices.length === 0
                ? `<p class="phase-notice">選択肢を設定中です。主催者の設定をお待ちください。</p>`
                : "";

            $("choicesBox").innerHTML = choices.map((choice, index) => `
                <button
                    type="button"
                    class="choice ${selectedChoice === index ? "selected" : ""}"
                    data-choice-index="${index}"
                    ${canSelect ? "" : "disabled"}
                >
                    <span class="choice-text">${index + 1}. ${escapeHtml(choice)}</span>
                    ${state.oddsVisible === false ? "" : `<strong class="choice-odds">${escapeHtml(state.odds?.[index] ?? "-")}x</strong>`}
                </button>
            `).join("") + emptyNotice + (state.status === "QUESTION_READY"
                ? `<p class="phase-notice">問題確認中です。主催者の「ベット開始」をお待ちください。</p>`
                : "");

            $("choicesBox").querySelectorAll("[data-choice-index]").forEach(button => {
                button.addEventListener("click", () => {
                    const index = Number(button.dataset.choiceIndex);
                    if (!["BETTING", "BETTING_CLOSING"].includes(state?.status) || !Number.isInteger(index)) return;
                    selectedChoice = index;
                    renderChoices();
                });
            });
            return;
        }

        // 順位予想モード（2連単・3連単など）
        if (rankSlotsBox) {
            rankSlotsBox.classList.remove("hidden");
            const allFilled = selectedChoices.length === rankCount && selectedChoices.every(v => Number.isInteger(v));
            const currentKey = allFilled ? selectionKey(selectedChoices) : "";
            const matchedCombo = allFilled && Array.isArray(state.combinationOdds)
                ? state.combinationOdds.find(item => item.key === currentKey)
                : null;

            rankSlotsBox.innerHTML = `
                <div class="rank-slots-header">
                    <span>1位〜${rankCount}位を順番に選択</span>
                    ${canSelect ? `<button type="button" class="secondary rank-reset-btn" data-reset-ranks>リセット</button>` : ""}
                </div>
                <div class="rank-slots-grid">
                    ${Array.from({ length: rankCount }, (_, slotIdx) => {
                        const chosenIdx = selectedChoices[slotIdx];
                        const hasValue = Number.isInteger(chosenIdx) && chosenIdx >= 0 && chosenIdx < choices.length;
                        const isActive = canSelect && activeRankSlot === slotIdx;
                        return `
                            <div class="rank-slot ${isActive ? "active" : ""} ${hasValue ? "filled" : ""}" data-rank-slot="${slotIdx}">
                                <span class="rank-slot-badge rank-${slotIdx + 1}">${slotIdx + 1}位</span>
                                <span class="rank-slot-value">${hasValue ? escapeHtml(choices[chosenIdx]) : "未選択"}</span>
                                ${canSelect && hasValue ? `<button type="button" class="rank-slot-clear" data-clear-slot="${slotIdx}" aria-label="${slotIdx + 1}位を解除">×</button>` : ""}
                            </div>
                        `;
                    }).join("")}
                </div>
                ${state.oddsVisible !== false && allFilled ? `
                    <div class="selected-combo-odds">
                        ${matchedCombo
                            ? `選択中の組み合わせオッズ：<strong>${escapeHtml(matchedCombo.odds ?? "-")}x</strong>`
                            : `選択中の組み合わせオッズ：<strong>未ベット</strong>（まだ誰もベットしていません）`}
                    </div>
                ` : ""}
            `;

            rankSlotsBox.querySelector("[data-reset-ranks]")?.addEventListener("click", () => {
                if (!canSelect) return;
                selectedChoices = Array(rankCount).fill(null);
                activeRankSlot = 0;
                renderChoices();
            });

            rankSlotsBox.querySelectorAll("[data-clear-slot]").forEach(btn => {
                btn.addEventListener("click", (event) => {
                    event.stopPropagation();
                    if (!canSelect) return;
                    const slotIdx = Number(btn.dataset.clearSlot);
                    if (!Number.isInteger(slotIdx)) return;
                    selectedChoices[slotIdx] = null;
                    activeRankSlot = slotIdx;
                    renderChoices();
                });
            });

            rankSlotsBox.querySelectorAll("[data-rank-slot]").forEach(slotEl => {
                slotEl.addEventListener("click", () => {
                    if (!canSelect) return;
                    const slotIdx = Number(slotEl.dataset.rankSlot);
                    if (!Number.isInteger(slotIdx)) return;
                    activeRankSlot = slotIdx;
                    renderChoices();
                });
            });
        }

        const emptyNotice = state.choiceSource === "participants" && choices.length === 0
            ? `<p class="phase-notice">選択肢を設定中です。主催者の設定をお待ちください。</p>`
            : "";

        $("choicesBox").innerHTML = choices.map((choice, index) => {
            const assignedRank = selectedChoices.indexOf(index);
            const hasRank = assignedRank !== -1;
            return `
                <button
                    type="button"
                    class="choice ${hasRank ? `selected rank-selected-${assignedRank + 1}` : ""}"
                    data-choice-index="${index}"
                    ${canSelect ? "" : "disabled"}
                >
                    <span class="choice-text">${index + 1}. ${escapeHtml(choice)}</span>
                    ${hasRank ? `<span class="rank-pill rank-${assignedRank + 1}">${assignedRank + 1}位</span>` : ""}
                </button>
            `;
        }).join("") + emptyNotice + (state.status === "QUESTION_READY"
            ? `<p class="phase-notice">問題確認中です。主催者の「ベット開始」をお待ちください。</p>`
            : "");

        $("choicesBox").querySelectorAll("[data-choice-index]").forEach(button => {
            button.addEventListener("click", () => {
                const index = Number(button.dataset.choiceIndex);
                if (!["BETTING", "BETTING_CLOSING"].includes(state?.status) || !Number.isInteger(index)) return;
                const existingRank = selectedChoices.indexOf(index);
                if (existingRank !== -1) {
                    selectedChoices[existingRank] = null;
                    activeRankSlot = existingRank;
                } else {
                    const targetSlot = (Number.isInteger(activeRankSlot) && activeRankSlot >= 0 && activeRankSlot < rankCount)
                        ? activeRankSlot
                        : 0;
                    selectedChoices[targetSlot] = index;
                    const nextEmpty = selectedChoices.indexOf(null);
                    if (nextEmpty !== -1) {
                        activeRankSlot = nextEmpty;
                    }
                }
                renderChoices();
            });
        });

        if (rankedOddsBox) {
            const combos = Array.isArray(state.combinationOdds) ? state.combinationOdds : [];
            if (state.status !== "QUESTION_READY" && state.oddsVisible !== false && combos.length > 0) {
                rankedOddsBox.classList.remove("hidden");
                rankedOddsBox.innerHTML = `
                    <div class="ranked-odds-title">現在の人気組み合わせ・オッズ（上位）</div>
                    <ul class="ranked-odds-list">
                        ${combos.slice(0, 10).map(item => `
                            <li>
                                <span class="ranked-odds-combo">${escapeHtml(formatSelectionText(item.choices, choices))}</span>
                                <strong class="ranked-odds-value">${escapeHtml(item.odds ?? "-")}x</strong>
                            </li>
                        `).join("")}
                    </ul>
                `;
            } else {
                rankedOddsBox.classList.add("hidden");
                rankedOddsBox.innerHTML = "";
            }
        }
    }

    function renderMyBetSummary() {
        const box = $("myBetSummary");
        if (!box) return;
        const activePhase = ["BETTING", "BETTING_CLOSING", "BETTING_CLOSED", "ANSWER_SET"].includes(state?.status);
        if (activePhase && myBetSummary && myBetSummary.round === state.round) {
            box.innerHTML = `現在のベット：<strong>${escapeHtml(myBetSummary.text)}</strong>（${Number(myBetSummary.amount || 0).toLocaleString()} pt）`;
            box.classList.remove("hidden");
        } else {
            box.innerHTML = "";
            box.classList.add("hidden");
        }
    }

    function isFinalRoundState() {
        if (!state) return false;
        if (state.isFinalRound !== undefined) return Boolean(state.isFinalRound);
        return state.round === state.config?.rounds;
    }

    function getEffectiveMaxBet() {
        if (!state || isFinalRoundState()) return null;
        const maxBet = Number(state.config?.maxBet);
        return Number.isSafeInteger(maxBet) && maxBet > 0 ? maxBet : null;
    }

    function getMaxAllowedAmount() {
        const participant = (state?.participants || []).find(
            item => String(item.number) === String(participantNumber)
        );
        const points = Math.max(0, Number(participant?.points || 0));
        const effectiveLimit = getEffectiveMaxBet();
        if (effectiveLimit !== null) {
            return Math.min(points, effectiveLimit);
        }
        return points;
    }

    function renderCarryoverNotice() {
        const banner = $("carryoverBanner");
        if (!banner) return;

        const isFinal = isFinalRoundState();
        const carryover = Number(state?.carryover || 0);

        // 最終問題かつキャリーオーバーが0点より多い場合のみユーザー通知
        if (isFinal && carryover > 0 && state.status !== "LOBBY") {
            banner.textContent = `🎁 キャリーオーバー放出！ 過去ラウンドでプールされた ${carryover.toLocaleString()} pt が配当に上乗せされます！`;
            banner.classList.remove("hidden");
        } else {
            banner.textContent = "";
            banner.classList.add("hidden");
        }
    }

    function renderBetControls() {
        const canBet = ["BETTING", "BETTING_CLOSING"].includes(state.status) && !betSending;
        $("betBtn").disabled = !canBet;
        $("betBtn").textContent = betSending
            ? "送信中..."
            : (state.status === "QUESTION_READY" ? "ベット開始待ち" : "ベットする");

        const stepperDisabled = !["BETTING", "BETTING_CLOSING"].includes(state.status) || betSending;
        $("amount").disabled = stepperDisabled;
        if ($("amountDown10")) $("amountDown10").disabled = stepperDisabled;
        if ($("amountDown5")) $("amountDown5").disabled = stepperDisabled;
        if ($("amountUp5")) $("amountUp5").disabled = stepperDisabled;
        if ($("amountUp10")) $("amountUp10").disabled = stepperDisabled;

        const limitHelp = $("betLimitHelp");
        if (limitHelp) {
            const isFinal = isFinalRoundState();
            const effectiveLimit = getEffectiveMaxBet();
            const carryover = Number(state?.carryover || 0);

            if (isFinal) {
                if (carryover > 0) {
                    limitHelp.textContent = `（🔥最終問題：上限なし！ ＋キャリーオーバー ${carryover.toLocaleString()} pt 放出！）`;
                } else if (state.config?.maxBet) {
                    limitHelp.textContent = "（🔥最終問題：上限なし！）";
                } else {
                    limitHelp.textContent = "（🔥最終問題）";
                }
            } else if (effectiveLimit !== null) {
                limitHelp.textContent = `（上限: ${effectiveLimit.toLocaleString()} pt）`;
            } else {
                limitHelp.textContent = "";
            }
        }

        const maxAllowed = Math.max(1, getMaxAllowedAmount());
        $("amount").max = String(maxAllowed);
    }

    function renderMessage() {
        const result = state.lastResult;
        if (!["RESULT", "FINISHED"].includes(state.status) || !result) return;

        const myResult = result.participantChanges?.find(
            item => String(item.participantNumber) === String(participantNumber)
        );
        const bonusPoints = Number(myResult?.bonusPoints || 0);
        const bonusText = bonusPoints > 0
            ? `・被ベットボーナス +${bonusPoints.toLocaleString()} pt`
            : "";

        if (!myResult || Number(myResult.betAmount) === 0) {
            $("message").textContent = `今回はベットしていません。獲得ポイント：${bonusPoints.toLocaleString()} pt${bonusText ? `（${bonusText.slice(1)}）` : ""}（${Number(myResult?.beforePoints || 0).toLocaleString()} pt → ${Number(myResult?.afterPoints ?? myResult?.points ?? 0).toLocaleString()} pt）`;
        } else if (myResult.isCorrect) {
            $("message").textContent =
                `正解！ +${Number(myResult.payout || 0).toLocaleString()} pt${bonusText}（${Number(myResult.beforePoints || 0).toLocaleString()} pt → ${Number(myResult.afterPoints ?? myResult.points ?? 0).toLocaleString()} pt）`;
        } else {
            $("message").textContent = `不正解。配当：0 pt${bonusText}（${Number(myResult.beforePoints || 0).toLocaleString()} pt → ${Number(myResult.afterPoints ?? myResult.points ?? 0).toLocaleString()} pt）`;
        }
    }

    function playStateTransition(previous, current) {
        if (!previous || !current || previous.status === current.status && previous.round === current.round) return;
        if (current.status === "QUESTION_READY" && isFinalRoundStateFor(current) &&
            (previous.status === "LOBBY" || current.round !== previous.round)) {
            showFinalQuestionSpectacle(current);
        } else if (previous.status === "LOBBY" && current.status === "QUESTION_READY") {
            showSpectacle("DERBY START!", "年末抜き打ちテスト開幕！", "GAME ON");
        } else if (current.status === "QUESTION_READY" && current.round !== previous.round) {
            showSpectacle(`第${current.round}ケース！`, "次のテスト観点です", "NEXT QUESTION");
        } else if (current.status === "BETTING" && previous.status === "QUESTION_READY") {
            showSpectacle("BET START!", "ベット受付スタート！", "PLACE YOUR BETS");
        } else if (current.status === "BETTING_CLOSING") {
            countdownAnimationEndsAt = Date.now() + 2300;
            showSpectacle("LAST BET!", "ベット締切まであと少し！", "FINAL COUNTDOWN");
        } else if (current.status === "BETTING_CLOSED") {
            showSpectacle("BET TIME OVER!", "ベット受付終了！", "NO MORE BETS");
        } else if (current.status === "RESULT") {
            showResultSpectacle(current);
        } else if (current.status === "FINAL_WAITING") {
            // 最終結果の公開までは専用待機画面を表示する
        } else if (current.status === "FINISHED") {
            // 最終ランキングは renderFinalResults() で表示
        }
    }

    function showResultSpectacle(current) {
        const result = current.lastResult || {};
        const answerText = result.answerChoice || current.questionChoices?.[result.answer] || "正解";
        showSpectacle("正解発表！", `正解は「${answerText}」！`, "THE ANSWER");
        const overlay = $("showOverlay");
        overlay?.classList.remove("show-overlay-active");
        overlay?.classList.add("show-overlay-result");
        const details = $("showOverlayDetails");
        if (!details) return;
        const mine = (result.participantChanges || []).find(item => String(item.participantNumber) === String(participantNumber));
        const bonusLine = mine && Number(mine.bonusPoints || 0) > 0
            ? `<span>被ベットボーナス（${Number(mine.bonusBettorCount || 0)}人 × ${Number(result.participantBetBonus || 0).toLocaleString()} pt）</span><b>+${Number(mine.bonusPoints).toLocaleString()} pt</b>`
            : "";
        details.innerHTML = `` +
            (mine ? `<div class="result-personal-card"><span>獲得・払戻点数</span><strong>${Number(mine.payout || 0).toLocaleString()} pt</strong>${bonusLine}<span>今回のポイント増減</span><b>${Number(mine.change || 0) > 0 ? "+" : ""}${Number(mine.change || 0).toLocaleString()} pt</b><span>クイズ前 → クイズ後</span><b>${Number(mine.beforePoints || 0).toLocaleString()} pt → ${Number(mine.afterPoints ?? mine.points ?? 0).toLocaleString()} pt</b></div>` : `<div class="result-personal-card">今回の獲得点数：0 pt</div>`);
        details.classList.add("visible");
        clearTimeout(overlayTimer);
        overlayTimer = setTimeout(() => {
            $("showOverlay")?.classList.add("hidden");
            $("showOverlay")?.classList.remove("show-overlay-result");
            details.classList.remove("visible");
            details.innerHTML = "";
        }, 9000);
    }

    function isFinalRoundStateFor(current) {
        return Number(current?.round) === Number(current?.config?.rounds);
    }

    function showFinalQuestionSpectacle(current) {
        const carryover = Math.max(0, Number(current?.carryover || 0));
        const details = $("showOverlayDetails");
        showSpectacle("FINAL QUESTION", "ついに最終テストケース！真のバグファインダーまであと少し！！", "THE GRAND FINALE");
        const overlay = $("showOverlay");
        if (!overlay) return;
        overlay.classList.add("show-overlay-final-question");
        if (details) {
            details.innerHTML = carryover > 0
                ? `<div class="final-question-carryover"><span>キャリーオーバー</span><strong>${carryover.toLocaleString()} pt</strong><b>この大量ポイントが最終テストケースの配当に上乗せ！</b></div>`
                : `<div class="final-question-no-carryover">ここまでの全ポイントを懸けた最終決戦！</div>`;
            details.classList.add("visible");
        }
        clearTimeout(overlayTimer);
        overlayTimer = setTimeout(() => {
            overlay.classList.add("hidden");
            overlay.classList.remove("show-overlay-final-question");
            details?.classList.remove("visible");
            if (details) details.innerHTML = "";
        }, 6500);
    }

function showSpectacle(title, subtitle, kicker) {
        const overlay = $("showOverlay");
        if (!overlay) return;
        $("showOverlayTitle").textContent = title;
        $("showOverlaySubtitle").textContent = subtitle;
        $("showOverlayKicker").textContent = kicker;
        const details = $("showOverlayDetails");
        if (details) { details.classList.remove("visible"); details.innerHTML = ""; }
        overlay.classList.remove("hidden", "show-overlay-active", "show-overlay-result", "show-overlay-final-question");
        void overlay.offsetWidth;
        overlay.classList.add("show-overlay-active");
        clearTimeout(overlayTimer);
        overlayTimer = setTimeout(() => overlay.classList.add("hidden"), 2300);
    }

    function showFinalWaiting() {
        const overlay = $("showOverlay");
        if (overlay) overlay.classList.add("hidden");
        if (overlayTimer) clearTimeout(overlayTimer);
    }

    function renderLiveAnnouncement() {
        const announcement = state.announcement || { revealed: [], topN: 10 };
        const allRevealed = Array.isArray(announcement.revealed) ? announcement.revealed : [];
        if (allRevealed.length < lastLiveAnnouncementRevealCount) {
            lastLiveAnnouncementRevealCount = 0;
            liveAnnouncementSpotlight = null;
        }
        if (allRevealed.length > lastLiveAnnouncementRevealCount) {
            const newest = allRevealed[allRevealed.length - 1];
            liveAnnouncementSpotlight = Number(newest.rank) <= Number(announcement.topN || 10) ? newest : null;
            lastLiveAnnouncementRevealCount = allRevealed.length;
        }
        const list = $("announcementRanking");
        if (!list) return;
        if (liveAnnouncementSpotlight) {
            const person = liveAnnouncementSpotlight;
            list.classList.add("announcement-spotlight-mode");
            list.innerHTML = `<li class="announcement-spotlight-card announcement-top-rank">
                <span class="spotlight-aura" aria-hidden="true"></span>
                <span class="spotlight-eyebrow">THE FINAL MOMENT</span>
                <span class="spotlight-crown" aria-hidden="true">👑</span>
                <span class="announcement-rank">${Number(person.rank)}位</span>
                <strong class="announcement-spotlight-name">${escapeHtml(person.name || `No.${person.participantNumber}`)}</strong>
                <span class="spotlight-title">${Number(person.rank) === 1 ? "CHAMPION" : "TOP WINNER"}</span>
                <span class="announcement-spotlight-points">${Number(person.points || 0).toLocaleString()} <small>pt</small></span>
                ${person.comment ? `<p>${escapeHtml(person.comment)}</p>` : ""}
                <span class="announcement-spotlight-caption">CONGRATULATIONS</span>
                <span class="spotlight-stars" aria-hidden="true">✦　✧　✦　✧　✦</span>
            </li>`;
        } else {
            list.classList.remove("announcement-spotlight-mode");
            const revealed = allRevealed.slice().sort((a, b) => Number(a.rank) - Number(b.rank));
            list.innerHTML = revealed.map(person => {
                const isTop = Number(person.rank) <= Number(announcement.topN || 10);
                return `<li class="${isTop ? "announcement-top-rank" : ""}">
                    <span class="announcement-rank">${Number(person.rank)}位</span>
                    <strong>${escapeHtml(person.name || `No.${person.participantNumber}`)}</strong>
                    <span>${Number(person.points || 0).toLocaleString()} pt</span>
                    ${person.comment ? `<p>${escapeHtml(person.comment)}</p>` : ""}
                </li>`;
            }).join("");
        }
        list.scrollTop = 0;
    }

    function renderFinalResults() {
        const participants = rankParticipants(state.participants || []);
        const myIndex = participants.findIndex(item => String(item.number) === String(participantNumber));
        const myParticipant = myIndex >= 0 ? participants[myIndex] : null;
        const myRank = myIndex >= 0 ? ordinalRank(participants, myIndex) : null;
        $("myFinalStanding").innerHTML = myParticipant
            ? `<div class="my-final-rank">${myRank}位</div><div class="my-final-name">${escapeHtml(myParticipant.name || participantName || "あなた")}</div><div class="my-final-points">${Number(myParticipant.points || 0).toLocaleString()} <small>pt</small></div>`
            : `<p>あなたの最終結果を取得できませんでした。</p>`;
        $("finalRanking").innerHTML = participants.map((participant, index) => {
            const rank = ordinalRank(participants, index);
            const isMe = String(participant.number) === String(participantNumber);
            return `<li class="${isMe ? "is-me" : ""}"><span class="final-rank-number">${rank}位</span><span class="final-rank-name">${escapeHtml(participant.name || `No.${participant.number}`)}${isMe ? "（あなた）" : ""}</span><strong class="final-rank-points">${Number(participant.points || 0).toLocaleString()} pt</strong></li>`;
        }).join("");
    }

    function renderBettingCountdown() {
        const panel = $("bettingCountdown");
        if (!panel) return;
        if (state?.status !== "BETTING_CLOSING" || !state.bettingDeadlineAt) {
            countdownAnimationEndsAt = 0;
            panel.classList.add("hidden");
            if (countdownTimer) clearInterval(countdownTimer);
            countdownTimer = null;
            return;
        }
        const update = () => {
            const startsAt = Number(state?.bettingCountdownStartsAt || 0);
            if (Date.now() < Math.max(startsAt, countdownAnimationEndsAt)) {
                panel.classList.add("hidden");
                return;
            }
            panel.classList.remove("hidden");
            const remaining = Math.max(0, Math.ceil((Number(state?.bettingDeadlineAt) - Date.now()) / 1000));
            $("bettingCountdownValue").textContent = String(remaining);
            panel.classList.toggle("countdown-urgent", remaining <= 5);
        };
        update();
        if (!countdownTimer) countdownTimer = setInterval(update, 200);
    }

    function changeAmount(delta) {
        const max = Math.max(1, getMaxAllowedAmount());
        const current = Number($("amount").value) || 1;
        $("amount").value = String(Math.min(max, Math.max(1, current + delta)));
    }

    function generateIdempotencyKey() {
        if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
            return crypto.randomUUID();
        }
        return `${Date.now()}-${Math.random().toString(36).slice(2, 11)}-${Math.random().toString(36).slice(2, 11)}`;
    }

    function placeBet() {
        if (!["BETTING", "BETTING_CLOSING"].includes(state?.status)) {
            $("message").textContent = "現在はベットできません。";
            return;
        }
        if (betSending) {
            $("message").textContent = "送信処理中です。お待ちください。";
            return;
        }

        const amount = Number($("amount").value);
        if (!Number.isSafeInteger(amount) || amount <= 0) {
            $("message").textContent = "ベット点数は1以上の整数で入力してください。";
            return;
        }

        const effectiveLimit = getEffectiveMaxBet();
        if (effectiveLimit !== null && amount > effectiveLimit) {
            $("message").textContent = `ベット上限は ${effectiveLimit.toLocaleString()} pt です（最終問題のみ制限なし）。`;
            return;
        }

        const choices = state.questionChoices || [];
        const rankCount = Math.max(1, Number(state.rankCount) || 1);
        let selectionToSend;

        if (rankCount === 1) {
            if (!Number.isInteger(selectedChoice) || selectedChoice < 0 || selectedChoice >= choices.length) {
                $("message").textContent = "選択肢を選択してください。";
                return;
            }
            selectionToSend = [selectedChoice];
        } else {
            if (
                !Array.isArray(selectedChoices) ||
                selectedChoices.length !== rankCount ||
                selectedChoices.some(idx => !Number.isInteger(idx) || idx < 0 || idx >= choices.length) ||
                new Set(selectedChoices).size !== rankCount
            ) {
                $("message").textContent = `1位〜${rankCount}位まで重複なくすべて選択してください。`;
                return;
            }
            selectionToSend = [...selectedChoices];
        }

        const selectionLabel = formatSelectionText(selectionToSend, choices);

        try {
            betSending = true;
            renderBetControls();
            $("message").textContent = "ベットを送信しています...";

            const idempotencyKey = generateIdempotencyKey();

            socket.emit("bet", {
                roomCode,
                participantNumber: Number(participantNumber),
                choice: rankCount === 1 ? selectionToSend[0] : undefined,
                choices: selectionToSend,
                amount,
                idempotencyKey
            }, (response) => {
                betSending = false;
                if (response?.ok) {
                    myBetSummary = {
                        round: state.round,
                        text: selectionLabel,
                        amount
                    };
                    $("message").textContent = `ベットを更新しました（${selectionLabel} / ${amount.toLocaleString()} pt）。`;
                } else {
                    $("message").textContent = response?.error || "ベットに失敗しました。";
                }
                render();
            });
        } catch (error) {
            betSending = false;
            renderBetControls();
            $("message").textContent = error?.message || "ベット送信中にエラーが発生しました。";
        }
    }
})();