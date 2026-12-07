/* 主催者画面 */
(() => {
    "use strict";

    const { api, escapeHtml, label, rankParticipants, ordinalRank, selectionKey, formatSelectionText, rankModeLabel } = window.GameUI;
    const socket = io();
    const $ = (id) => document.getElementById(id);

    let state = null;
    let roomCode = "";
    let hostToken = "";
    let participantUrl = "";
    let participantsPageUrl = "";
    let editableQuestions = [];
    let activeTabId = "tab-control";
    let previousState = null;
    let overlayTimer = null;
    let countdownTimer = null;
    let countdownAnimationEndsAt = 0;
    let lastEditorStateKey = "";
    let selectedAnswerIndex = null;
    let selectedAnswerRanks = [];
    let activeAnswerRankSlot = 0;
    let autoAnnouncementTimer = null;
    let lastAnnouncementSettingsKey = "";
    let lastAnnouncementRevealCount = 0;
    let announcementSpotlight = null;
    let announcementSpotlightTimer = null;

    const ACTIONS = {
        LOBBY: [["ダービー開始", "start"]],
        QUESTION_READY: [["ベット開始", "startBetting"]],
        BETTING: [["ベット締切", "closeBetting"]],
        BETTING_CLOSING: [],
        BETTING_CLOSED: [],
        ANSWER_SET: [["結果確定", "finalize"]],
        RESULT: [["次の問題", "next"]],
        FINAL_WAITING: [],
        ANNOUNCING: []
    };

    initialize();

    function initialize() {
        bindSocketEvents();
        bindControls();
        loadParticipantDataSets();
        restoreHostRoom();
    }

    function bindControls() {
        $("createRoomBtn")?.addEventListener("click", createRoom);
        $("createQuestionsJsonFile")?.addEventListener("change", () => {
            const file = $("createQuestionsJsonFile").files?.[0];
            if (file) $("createMessage").textContent = `ローカル問題ファイルを選択しました：${file.name}`;
        });
        // 管理ボタンはイベント委譲でも受け付け、DOM再描画や古いHTMLとの差異に強くする。
        document.addEventListener("click", (event) => {
            const loadButton = event.target.closest("#loadRoomsBtn");
            if (loadButton) {
                event.preventDefault();
                loadAdminRooms();
                return;
            }
            const resetButton = event.target.closest("#deleteAllRoomsBtn");
            if (resetButton) {
                event.preventDefault();
                deleteAllAdminRooms();
            }
        });
        $("downloadBackupBtn")?.addEventListener("click", downloadResumeBackup);
        $("restoreBackupFile")?.addEventListener("change", restoreResumeBackup);
        $("announcementTopN")?.addEventListener("input", renderAnnouncementCommentPresets);
        $("saveAnnouncementSettingsBtn")?.addEventListener("click", () => hostAction("saveAnnouncementSettings", null));
        // 発表開始ボタンは画面再描画や古いHTMLとの差異に備えてイベント委譲で処理する。
        document.addEventListener("click", (event) => {
            const button = event.target.closest("#startAnnouncementBtn");
            if (!button) return;
            event.preventDefault();
            event.stopPropagation();

            const isFinalRound = Number(state?.round) >= Number(state?.config?.rounds);
            if (!isFinalRound) {
                $("hostMessage").textContent = "最終問題の結果確定後に操作してください。";
                return;
            }

            if (state?.status === "RESULT") {
                hostAction("prepareAnnouncement", null);
            } else if (state?.status === "FINAL_WAITING") {
                hostAction("startAnnouncement", null);
            } else {
                $("hostMessage").textContent = "現在の画面ではランキング発表を開始できません。画面を更新して状態を確認してください。";
            }
        });
        $("externalAnnouncementBtn")?.addEventListener("click", () => hostAction("finish", null));
        $("publishExternalResultsBtn")?.addEventListener("click", () => hostAction("publishFinalResults", null));
        $("revealNextBtn")?.addEventListener("click", () => {
            if (state?.announcement?.autoPaused) hostAction("continueAutoAnnouncement", null);
            else hostAction("revealNext", null);
        });
        $("publishAnnouncementBtn")?.addEventListener("click", () => hostAction("publishFinalResults", null));
        $("copyParticipantUrlBtn")?.addEventListener("click", copyParticipantUrl);
        $("copyParticipantsPageUrlBtn")?.addEventListener("click", copyParticipantsPageUrl);
        $("returnToCreateBtn")?.addEventListener("click", returnToCreate);
        $("addNextQuestionBtn")?.addEventListener("click", addNextQuestion);
        $("addQuestionBtn")?.addEventListener("click", addQuestion);
        $("saveQuestionsBtn")?.addEventListener("click", saveQuestions);
        $("importQuestionsJsonBtn")?.addEventListener("click", importQuestionsJson);
        $("questionEditor")?.addEventListener("click", handleEditorClick);
        $("questionEditor")?.addEventListener("change", handleEditorChange);
        $("roomAdminList")?.addEventListener("click", event => {
            const resumeButton = event.target.closest("[data-resume-room]");
            if (resumeButton) {
                const code = resumeButton.dataset.resumeRoom;
                const token = resumeButton.dataset.hostToken;
                if (code && token) {
                    localStorage.setItem(`host:${code}`, token);
                    location.href = `/host.html?room=${encodeURIComponent(code)}`;
                }
                return;
            }
            const button = event.target.closest("[data-delete-room]");
            if (button) deleteAdminRoom(button.dataset.deleteRoom);
        });
        $("progressBackupList")?.addEventListener("click", event => {
            const restoreButton = event.target.closest("[data-restore-progress]");
            if (restoreButton) {
                restoreProgressBackup(restoreButton.dataset.restoreProgress);
            }
        });

        document.querySelectorAll(".tab-btn").forEach(button => {
            button.addEventListener("click", () => switchTab(button.dataset.tab));
        });
    }

    function roomAdminHeaders() {
        return { "x-room-admin-password": "admin" };
    }

    function formatRoomCreatedAt(value) {
        return value ? new Date(value).toLocaleString("ja-JP") : "作成日時不明";
    }

    async function loadAdminRooms() {
        const button = $("loadRoomsBtn");
        const message = $("roomAdminMessage");
        const count = $("roomAdminCount");
        const list = $("roomAdminList");
        if (message) message.textContent = "ルーム一覧を取得しています...";
        if (button) button.disabled = true;
        try {
            const [result, progressResult] = await Promise.all([
                api("/api/admin/rooms", {
                    cache: "no-store",
                    headers: roomAdminHeaders()
                }),
                api("/api/admin/progress", {
                    cache: "no-store",
                    headers: roomAdminHeaders()
                }).catch(() => ({ progressFiles: [] }))
            ]);
            renderAdminRooms(Array.isArray(result.rooms) ? result.rooms : []);
            renderProgressBackups(Array.isArray(progressResult.progressFiles) ? progressResult.progressFiles : []);
            if (message) message.textContent = `ルーム一覧を更新しました（${result.count ?? result.rooms?.length ?? 0}件）。`;
        } catch (error) {
            console.error("[ルーム管理] 一覧取得に失敗しました:", error);
            if (message) message.textContent = `ルーム一覧を取得できませんでした：${error.message || "原因不明のエラー"}`;
            if (count) count.textContent = "取得失敗";
            if (list) list.replaceChildren();
            const resetButton = $("deleteAllRoomsBtn");
            if (resetButton) resetButton.disabled = false;
        } finally {
            if (button) button.disabled = false;
        }
    }

    function renderAdminRooms(rooms) {
        $("roomAdminCount").textContent = `${rooms.length}ルーム`;
        // ルームが0件でも、残存する参加者データセット等を初期化できるよう有効にする。
        $("deleteAllRoomsBtn").disabled = false;
        const list = $("roomAdminList");
        list.replaceChildren();
        if (!rooms.length) {
            const empty = document.createElement("p");
            empty.className = "help";
            empty.textContent = "現在、ルームはありません。";
            list.append(empty);
            return;
        }
        for (const room of rooms) {
            const item = document.createElement("div");
            item.className = "room-admin-item";
            const main = document.createElement("div");
            main.className = "room-admin-item-main";
            const title = document.createElement("strong");
            title.textContent = `ルームID：${room.code}`;
            const detail = document.createElement("span");
            detail.textContent = `${label(room.status)} / ${room.round}/${room.rounds}ラウンド / 参加者 ${room.participantCount}名 / ${formatRoomCreatedAt(room.createdAt)}`;
            main.append(title, detail);
            const actions = document.createElement("div");
            actions.className = "room-admin-controls";
            const resume = document.createElement("button");
            resume.type = "button";
            resume.className = "secondary compact";
            resume.dataset.resumeRoom = room.code;
            resume.dataset.hostToken = room.hostToken || "";
            resume.textContent = "このルームを再開";
            resume.disabled = !room.hostToken;
            const button = document.createElement("button");
            button.type = "button";
            button.className = "secondary compact room-admin-danger";
            button.dataset.deleteRoom = room.code;
            button.textContent = "削除";
            actions.append(resume, button);
            item.append(main, actions);
            list.append(item);
        }
    }

    async function deleteAdminRoom(code) {
        if (!confirm(`ルーム「${code}」を削除しますか？\nこのルームと、このルームだけで使用されている参加者データセット・途中経過JSONを削除します。共有中のデータセットは保持します。`)) return;
        try {
            const result = await api(`/api/admin/rooms/${encodeURIComponent(code)}`, {
                method: "DELETE",
                headers: roomAdminHeaders()
            });
            $("roomAdminMessage").textContent = `ルーム ${result.roomCode} を削除しました。`;
            if (roomCode === result.roomCode) {
                localStorage.removeItem(`host:${roomCode}`);
                state = null;
                $("hostScreen").classList.add("hidden");
                $("createScreen").classList.remove("hidden");
                roomCode = "";
                hostToken = "";
                participantUrl = "";
                participantsPageUrl = "";
                history.replaceState(null, "", "/host.html");
            }
            await loadAdminRooms();
            await loadParticipantDataSets();
        } catch (error) {
            $("roomAdminMessage").textContent = error.message || "ルームを削除できませんでした。";
        }
    }

    async function deleteAllAdminRooms() {
        const message = $("roomAdminMessage");
        if (!confirm("本当に全データを初期化しますか？\\n全ルーム・全参加者データセット・全途中経過JSON・参加者番号カウンターを削除し、ツールの初回起動時と同じ状態に戻します。\\nこの操作は取り消せません。questions.json と announcement-settings.json は設定ファイルとして保持されます。")) return;
        const button = $("deleteAllRoomsBtn");
        if (button) button.disabled = true;
        if (message) message.textContent = "全データを初期化しています...";
        try {
            const result = await api("/api/admin/rooms", {
                method: "DELETE",
                cache: "no-store",
                headers: roomAdminHeaders()
            });
            if (message) message.textContent = `${result.deleted}ルーム、${result.deletedDataSets || 0}件の参加者データセットを削除し、初期状態に戻しました。`;
            if (roomCode) {
                localStorage.removeItem(`host:${roomCode}`);
                state = null;
                $("hostScreen")?.classList.add("hidden");
                $("createScreen")?.classList.remove("hidden");
                roomCode = "";
                hostToken = "";
                participantUrl = "";
                participantsPageUrl = "";
                history.replaceState(null, "", "/host.html");
            }
            await loadAdminRooms();
            await loadParticipantDataSets();
            if (message) message.textContent = "全データを初期化しました。ルーム・参加者データ・途中経過JSONは空の状態です。";
        } catch (error) {
            console.error("[ルーム管理] 全データ初期化に失敗しました:", error);
            if (message) message.textContent = `全データ初期化に失敗しました：${error.message || "原因不明のエラー"}`;
        } finally {
            if (button) button.disabled = false;
        }
    }

    async function downloadResumeBackup() {
        const button = $("downloadBackupBtn");
        const message = $("roomAdminMessage");
        if (button) button.disabled = true;
        if (message) message.textContent = "途中再開用データを作成しています...";
        try {
            const response = await fetch("/api/admin/backup", { cache: "no-store", headers: roomAdminHeaders() });
            if (!response.ok) {
                let detail = `HTTP ${response.status}`;
                try { detail = (await response.json()).error || detail; } catch {}
                throw new Error(detail);
            }
            const blob = await response.blob();
            const url = URL.createObjectURL(blob);
            const link = document.createElement("a");
            link.href = url;
            link.download = `bet-live-game-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
            document.body.append(link);
            link.click();
            link.remove();
            URL.revokeObjectURL(url);
            if (message) message.textContent = "途中再開用データを保存しました。ファイルを安全な場所に保管してください。";
        } catch (error) {
            console.error("[バックアップ保存]", error);
            if (message) message.textContent = `バックアップ保存に失敗しました：${error.message}`;
        } finally {
            if (button) button.disabled = false;
        }
    }

    function renderProgressBackups(files) {
        const list = $("progressBackupList");
        if (!list) return;
        list.replaceChildren();
        if (!files.length) return;

        const heading = document.createElement("h3");
        heading.textContent = "自動保存された途中経過バックアップ（各問確定時）";
        heading.style.margin = "12px 0 6px";
        list.append(heading);

        for (const file of files) {
            const item = document.createElement("div");
            item.className = "room-admin-item";
            const main = document.createElement("div");
            main.className = "room-admin-item-main";
            const title = document.createElement("strong");
            title.textContent = `${file.roomCode} / 第${file.round}問終了時点（${file.fileName}）`;
            const detail = document.createElement("span");
            detail.textContent = `${file.question ? `${file.question} / ` : ""}参加者 ${file.participantCount}名 / ${formatRoomCreatedAt(file.savedAt)}`;
            main.append(title, detail);
            const actions = document.createElement("div");
            actions.className = "room-admin-controls";
            const restoreBtn = document.createElement("button");
            restoreBtn.type = "button";
            restoreBtn.className = "secondary compact";
            restoreBtn.dataset.restoreProgress = file.fileName;
            restoreBtn.textContent = "この時点から再開";
            actions.append(restoreBtn);
            item.append(main, actions);
            list.append(item);
        }
    }

    async function restoreProgressBackup(fileName) {
        if (!fileName) return;
        if (!confirm(`自動保存バックアップ「${fileName}」から再開しますか？`)) return;
        const message = $("roomAdminMessage");
        if (message) message.textContent = "途中経過バックアップを復元しています...";
        try {
            const result = await api("/api/admin/progress/restore", {
                method: "POST",
                headers: { ...roomAdminHeaders(), "Content-Type": "application/json" },
                body: JSON.stringify({ fileName })
            });
            if (result.restoredRoomCode && result.hostToken) {
                localStorage.setItem(`host:${result.restoredRoomCode}`, result.hostToken);
                if (roomCode === result.restoredRoomCode) {
                    hostToken = result.hostToken;
                    subscribeRoom();
                    loadQuestions();
                }
            }
            if (message) {
                message.textContent = `ルーム ${result.restoredRoomCode}（第${result.round}問終了時点）を復元しました。「このルームを再開」から操作を続けられます。`;
            }
            await loadAdminRooms();
            await loadParticipantDataSets();
        } catch (error) {
            console.error("[途中経過復元]", error);
            if (message) message.textContent = `途中経過の復元に失敗しました：${error.message}`;
        }
    }

    async function restoreResumeBackup(event) {
        const input = event.currentTarget;
        const file = input.files?.[0];
        if (!file) return;
        const message = $("roomAdminMessage");
        try {
            if (file.size > 45 * 1024 * 1024) throw new Error("バックアップファイルは45MB以下にしてください。");
            const backup = JSON.parse(await file.text());
            const isRoundProgress = backup?.format === "bet-live-game-round-progress";
            const confirmMsg = isRoundProgress
                ? `「${file.name}」（問題ごとの自動保存バックアップ）からルームを再開しますか？`
                : `「${file.name}」のバックアップを読み込みますか？\n現在サーバーに保存されている全ルーム・参加者データ・途中経過JSONは、バックアップの内容に置き換わります。`;
            if (!confirm(confirmMsg)) return;
            if (message) message.textContent = "バックアップを確認・復元しています...";
            const result = await api("/api/admin/backup/restore", {
                method: "POST",
                headers: { ...roomAdminHeaders(), "Content-Type": "application/json" },
                body: JSON.stringify(backup)
            });
            if (result.restoredRoomCode && result.hostToken) {
                localStorage.setItem(`host:${result.restoredRoomCode}`, result.hostToken);
                if (roomCode === result.restoredRoomCode) {
                    hostToken = result.hostToken;
                    subscribeRoom();
                    loadQuestions();
                }
            }
            if (message) {
                message.textContent = result.restoredRoomCode
                    ? `ルーム ${result.restoredRoomCode}（第${result.round}問終了時点）を復元しました。「このルームを再開」から操作を続けられます。`
                    : `復元しました：${result.restoredRooms}ルーム、参加者データセット${result.restoredDataSets}件。「このルームを再開」から操作を続けられます。`;
            }
            await loadAdminRooms();
            await loadParticipantDataSets();
        } catch (error) {
            console.error("[バックアップ復元]", error);
            if (message) message.textContent = `バックアップの読み込みに失敗しました：${error.message}`;
        } finally {
            input.value = "";
        }
    }

    function switchTab(tabId) {
        activeTabId = tabId;
        document.querySelectorAll(".tab-btn").forEach(button => {
            button.classList.toggle("active", button.dataset.tab === tabId);
        });
        document.querySelectorAll(".tab-content").forEach(content => {
            content.classList.toggle("hidden", content.id !== tabId);
        });
    }

    function bindSocketEvents() {
        socket.on("connect", () => {
            $("connection").textContent = "● 接続済み";
            subscribeRoom();
        });

        socket.on("disconnect", () => {
            $("connection").textContent = "再接続中...";
        });

        socket.on("hostState", (newState) => {
            previousState = state;
            state = newState;
            const rankCount = Math.max(1, Number(state.rankCount) || 1);
            const prevRankCount = Math.max(1, Number(previousState?.rankCount) || 1);
            if (!previousState || previousState.round !== state.round || state.status === "QUESTION_READY" || prevRankCount !== rankCount) {
                selectedAnswerIndex = null;
                selectedAnswerRanks = Array(rankCount).fill(null);
                activeAnswerRankSlot = 0;
            }
            if (rankCount === 1 && Number.isInteger(state.answer)) {
                selectedAnswerIndex = state.answer;
            } else if (rankCount > 1 && Array.isArray(state.answer)) {
                selectedAnswerRanks = state.answer.map(Number);
            }
            playStateTransition(previousState, state);
            syncAnnouncementSettings(state.announcementSettings);
            render();
            if (state.status === "ANNOUNCING" && state.announcement?.autoBatchesRemaining && !autoAnnouncementTimer) {
                scheduleAutoAnnouncementBatch();
            }
        });

        socket.on("roomError", (result) => {
            $("hostMessage").textContent =
                result?.error || "ルーム情報を取得できませんでした。";
        });
    }

    async function loadParticipantDataSets() {
        try {
            const result = await api("/api/participant-data");
            $("participantDataId").innerHTML = [
                '<option value="">未選択（空のデータ）</option>',
                ...(result.dataSets || []).map(dataSet =>
                    `<option value="${escapeHtml(dataSet.id)}">${escapeHtml(dataSet.name)}（${Number(dataSet.memberCount || 0)}名）</option>`
                )
            ].join("");
        } catch (error) {
            $("createMessage").textContent = error.message;
        }
    }

    function restoreHostRoom() {
        roomCode = new URLSearchParams(location.search)
            .get("room")?.trim().toUpperCase() || "";
        if (!roomCode) return;

        hostToken = localStorage.getItem(`host:${roomCode}`) || "";
        if (!hostToken) return;

        participantUrl = `${location.origin}/?room=${encodeURIComponent(roomCode)}`;
        participantsPageUrl = `${location.origin}/participants?room=${encodeURIComponent(roomCode)}`;
        showHostScreen();
        loadQuestions();
    }

    function subscribeRoom() {
        if (roomCode && socket.connected) {
            socket.emit("subscribe", { roomCode, hostToken });
        }
    }

    async function createRoom() {
        try {
            const initialPoints = Number($("points").value);

            if (!Number.isSafeInteger(initialPoints) || initialPoints < 1) {
                throw new Error("初期ポイントは1以上の整数にしてください。");
            }

            const maxBetInput = $("maxBet")?.value.trim();
            let maxBet = null;
            if (maxBetInput) {
                maxBet = Number(maxBetInput);
                if (!Number.isSafeInteger(maxBet) || maxBet < 1) {
                    throw new Error("ベット上限は1以上の整数にしてください（未指定の場合は空欄）。");
                }
            }

            const localQuestionFile = $("createQuestionsJsonFile")?.files?.[0];
            const localQuestions = localQuestionFile
                ? await parseQuestionsJsonFile(localQuestionFile)
                : null;

            const createPayload = {
                initialPoints,
                maxBet,
                roomCode: $("requestedRoomId")?.value.trim() || "",
                participantDataId: $("participantDataId").value,
                newParticipantDataName: $("newParticipantDataName").value.trim()
            };
            if (localQuestions) createPayload.questions = localQuestions;

            const result = await api("/api/rooms", {
                method: "POST",
                body: JSON.stringify(createPayload)
            });

            roomCode = result.roomCode;
            hostToken = result.hostToken;
            participantUrl = result.url;
            participantsPageUrl = result.participantsUrl || `${location.origin}/participants?room=${encodeURIComponent(roomCode)}`;

            localStorage.setItem(`host:${roomCode}`, hostToken);

            const url = new URL(location.href);
            url.searchParams.set("room", roomCode);
            history.replaceState(null, "", url);

            $("qr").src = result.qr;
            $("dataName").textContent = `参加者データ: ${result.participantDataName || ""}`;
            $("createMessage").textContent = "";

            showHostScreen("tab-invite");
            subscribeRoom();
            await loadQuestions();
        } catch (error) {
            $("createMessage").textContent = error.message || "ルームを作成できませんでした。";
        }
    }

    function showHostScreen(defaultTab = "tab-control") {
        $("createScreen").classList.add("hidden");
        $("hostScreen").classList.remove("hidden");
        $("roomId").textContent = `ルームID: ${roomCode}`;
        $("participantUrl").textContent = participantUrl;
        participantsPageUrl ||= `${location.origin}/participants?room=${encodeURIComponent(roomCode)}`;
        if ($("participantsPageUrl")) $("participantsPageUrl").textContent = participantsPageUrl;
        if ($("openParticipantsPageLink")) $("openParticipantsPageLink").href = participantsPageUrl;

        if (participantUrl && !$("qr").src) {
            $("qr").alt = "参加用QRコード（再読み込み後は再作成が必要な場合があります）";
        }
        // 呼び出し元から指定されたタブを優先する（新規作成時は参加QRを表示）
        switchTab(defaultTab || activeTabId || "tab-control");
        subscribeRoom();
    }

    function returnToCreate() {
        state = null;
        lastEditorStateKey = "";
        roomCode = "";
        hostToken = "";
        participantUrl = "";
        participantsPageUrl = "";

        history.replaceState(null, "", "/host.html");
        $("hostScreen").classList.add("hidden");
        $("createScreen").classList.remove("hidden");
        $("hostButtons").innerHTML = "";
        loadParticipantDataSets();
    }

    function render() {
        if (!state) return;

        $("status").textContent = label(state.status);
        $("roomId").textContent = `ルームID: ${state.code}`;
        $("dataName").textContent = `参加者データ: ${state.participantDataName || ""}`;
        const maxBetText = state.config?.maxBet
            ? ` | ベット上限: ${Number(state.config.maxBet).toLocaleString()} pt（最終問題は無制限）`
            : "";
        $("meta").textContent =
            `${state.round}/${state.config?.rounds ?? "-"} ラウンド | 参加者 ${(state.participants || []).length}名${maxBetText}`;

        const isFinal = state.round === state.config?.rounds;
        const carryover = Number(state.carryover || 0);
        const banner = $("carryoverBanner");
        if (banner) {
            if (isFinal && carryover > 0 && state.status !== "LOBBY") {
                banner.textContent = `🎁 最終問題キャリーオーバー放出！ 過去プールされた ${carryover.toLocaleString()} pt が配当に上乗せされます！`;
                banner.classList.remove("hidden");
            } else {
                banner.textContent = "";
                banner.classList.add("hidden");
            }
        }

        renderQuestion();
        renderOdds();
        renderRanking();
        renderResult();
        renderControls();
        const editorStateKey = `${state.status}:${state.round}`;
        if (editorStateKey !== lastEditorStateKey) {
            lastEditorStateKey = editorStateKey;
            renderQuestionEditorState();
        } else {
            refreshParticipantPickers();
        }
        renderBettingCountdown();
    }

    function refreshParticipantPickers() {
        const editor = $("questionEditor");
        if (!editor) return;
        const locked = lockedQuestionCount();
        editor.querySelectorAll("[data-participant-picker]").forEach(picker => {
            const qi = Number(picker.dataset.participantPicker);
            const section = picker.closest("[data-question-index]");
            if (!section || !editableQuestions[qi]) return;
            const checkedNums = [...section.querySelectorAll("[data-participant-pick]:checked")]
                .map(cb => Number(cb.value))
                .filter(n => Number.isSafeInteger(n) && n > 0);
            if (section.querySelector("[data-participant-pick]")) {
                editableQuestions[qi].participantNumbers = [...new Set(checkedNums)].sort((a, b) => a - b);
            }
            const readOnly = qi < locked || (state?.status === "BETTING" && qi === Number(state.round) - 1);
            picker.outerHTML = renderParticipantPickerHtml(editableQuestions[qi], qi, readOnly);
        });
    }

    function renderQuestion() {
        const visible = state.status !== "LOBBY";
        const rankCount = Math.max(1, Number(state.rankCount) || 1);
        const badges = $("questionBadges");
        if (badges) {
            if (visible) {
                const items = [
                    `<span class="q-badge ${rankCount > 1 ? "q-badge-ranked" : ""}">${escapeHtml(rankModeLabel(rankCount))}</span>`
                ];
                if (state.choiceSource === "participants") {
                    items.push(`<span class="q-badge q-badge-participants">参加者から選択</span>`);
                    if (Number(state.participantBetBonus || 0) > 0) {
                        items.push(`<span class="q-badge q-badge-bonus">被ベットボーナス: ${Number(state.participantBetBonus).toLocaleString()} pt/人</span>`);
                    }
                }
                badges.innerHTML = items.join("");
                badges.classList.remove("hidden");
            } else {
                badges.innerHTML = "";
                badges.classList.add("hidden");
            }
        }

        $("question").textContent = visible
            ? (state.question || "")
            : "ゲーム開始前";

        const choices = state.questionChoices || [];
        $("questionChoices").classList.toggle("compact-list", choices.length > 6);
        $("questionChoices").innerHTML = visible
            ? choices.map(choice => `<li>${escapeHtml(choice)}</li>`).join("")
            : "";
    }

    function renderOdds() {
        const canSelectAnswer = state.status === "BETTING_CLOSED";
        const rankCount = Math.max(1, Number(state.rankCount) || 1);
        const choices = state.questionChoices || [];
        const answerHelp = $("answerSelectHelp");
        const rankSlotsBox = $("hostRankSlotsBox");
        const rankedOddsBox = $("hostRankedOddsBox");
        const oddsHeading = $("oddsHeading");

        if (answerHelp) {
            answerHelp.classList.toggle("hidden", !canSelectAnswer);
            if (canSelectAnswer) {
                answerHelp.textContent = rankCount === 1
                    ? "正解候補のオッズボタンを選択し、内容を確認してから確定してください。"
                    : `1位〜${rankCount}位の正解候補を順番に選択し、内容を確認してから確定してください。`;
            }
        }

        if (state.status === "LOBBY") {
            rankSlotsBox?.classList.add("hidden");
            if (rankSlotsBox) rankSlotsBox.innerHTML = "";
            rankedOddsBox?.classList.add("hidden");
            if (rankedOddsBox) rankedOddsBox.innerHTML = "";
            $("oddsBox").innerHTML = "";
            return;
        }

        if (rankCount === 1) {
            rankSlotsBox?.classList.add("hidden");
            if (rankSlotsBox) rankSlotsBox.innerHTML = "";
            rankedOddsBox?.classList.add("hidden");
            if (rankedOddsBox) rankedOddsBox.innerHTML = "";
            if (Number.isInteger(state.answer)) selectedAnswerIndex = state.answer;
            if (oddsHeading) oddsHeading.textContent = "現在のオッズ（主催者専用）";

            const minNeeded = Math.max(2, rankCount);
            const participantShortage = state.status === "QUESTION_READY" &&
                state.choiceSource === "participants" &&
                choices.length < minNeeded;

            $("oddsBox").innerHTML = choices.map((choice, index) => {
                const odds = state.odds?.[index];
                const choiceText = choices[index] || `選択肢 ${index + 1}`;
                const selected = selectedAnswerIndex === index;
                const content = `
                    <span class="odds-choice-number">選択肢 ${index + 1}</span>
                    <span class="odds-choice-text">${escapeHtml(choiceText)}</span>
                    <strong>${escapeHtml(odds ?? "-")}x</strong>
                    ${selected ? '<span class="odds-answer-mark">✓ 正解に設定済み</span>' : ""}
                `;
                return canSelectAnswer
                    ? `<button type="button" class="odds-card answer-select ${selected ? "answer-selected" : ""}" data-answer-index="${index}" aria-pressed="${selected}">${content}</button>`
                    : `<div class="odds-card ${selected ? "answer-selected" : ""}">${content}</div>`;
            }).join("") + (participantShortage
                ? `<p class="phase-notice">※ 参加者選択肢モード：現在 ${choices.length} 名選択中（「問題編集」タブで最低 ${minNeeded} 名の参加者を選択して保存してください）</p>`
                : "");

            if (canSelectAnswer && Number.isInteger(selectedAnswerIndex)) {
                const selectedChoice = choices[selectedAnswerIndex] || `選択肢 ${selectedAnswerIndex + 1}`;
                $("oddsBox").insertAdjacentHTML("beforeend", `
                    <div class="answer-confirm-area">
                        <p>現在の正解候補：<strong>${escapeHtml(selectedChoice)}</strong></p>
                        <button type="button" class="answer-confirm-button" data-confirm-answer>
                            この選択肢で正解を確定
                        </button>
                    </div>
                `);
            }

            $("oddsBox").querySelectorAll("[data-answer-index]").forEach(button => {
                button.addEventListener("click", () => {
                    const index = Number(button.dataset.answerIndex);
                    if (!Number.isInteger(index) || index < 0 || index >= choices.length) return;
                    selectedAnswerIndex = index;
                    renderOdds();
                    $("hostMessage").textContent = `正解候補を「${choices[index] || "選択肢"}」に変更しました。確定ボタンを押すまでは変更できます。`;
                });
            });

            $("oddsBox").querySelector("[data-confirm-answer]")?.addEventListener("click", () => {
                if (!Number.isInteger(selectedAnswerIndex)) return;
                hostAction("setAnswer", selectedAnswerIndex);
            });
            return;
        }

        // 順位予想モード（2連単・3連単など）
        if (Array.isArray(state.answer)) {
            selectedAnswerRanks = state.answer.map(Number);
        } else if (!Array.isArray(selectedAnswerRanks) || selectedAnswerRanks.length !== rankCount) {
            selectedAnswerRanks = Array(rankCount).fill(null);
        }
        if (oddsHeading) {
            oddsHeading.textContent = canSelectAnswer
                ? `正解順位の設定（1位〜${rankCount}位を選択）`
                : "現在のオッズ・人気組み合わせ（主催者専用）";
        }

        const combos = Array.isArray(state.combinationOdds) ? state.combinationOdds : [];
        const allFilled = selectedAnswerRanks.length === rankCount &&
            selectedAnswerRanks.every(idx => Number.isInteger(idx) && idx >= 0 && idx < choices.length) &&
            new Set(selectedAnswerRanks).size === rankCount;

        if (rankSlotsBox) {
            if (canSelectAnswer) {
                rankSlotsBox.classList.remove("hidden");
                const currentKey = allFilled ? selectionKey(selectedAnswerRanks) : "";
                const matchedCombo = allFilled ? combos.find(item => item.key === currentKey) : null;
                rankSlotsBox.innerHTML = `
                    <div class="rank-slots-header">
                        <span>正解の順位（1位〜${rankCount}位）を選択</span>
                        <button type="button" class="secondary rank-reset-btn" data-host-reset-ranks>リセット</button>
                    </div>
                    <div class="rank-slots-grid">
                        ${Array.from({ length: rankCount }, (_, slotIdx) => {
                            const chosenIdx = selectedAnswerRanks[slotIdx];
                            const hasValue = Number.isInteger(chosenIdx) && chosenIdx >= 0 && chosenIdx < choices.length;
                            const isActive = activeAnswerRankSlot === slotIdx;
                            return `
                                <div class="rank-slot ${isActive ? "active" : ""} ${hasValue ? "filled" : ""}" data-host-rank-slot="${slotIdx}">
                                    <span class="rank-slot-badge rank-${slotIdx + 1}">${slotIdx + 1}位</span>
                                    <span class="rank-slot-value">${hasValue ? escapeHtml(choices[chosenIdx]) : "未選択"}</span>
                                    ${hasValue ? `<button type="button" class="rank-slot-clear" data-host-clear-slot="${slotIdx}" aria-label="${slotIdx + 1}位を解除">×</button>` : ""}
                                </div>
                            `;
                        }).join("")}
                    </div>
                    ${allFilled ? `
                        <div class="selected-combo-odds">
                            ${matchedCombo
                                ? `この組み合わせのオッズ：<strong>${escapeHtml(matchedCombo.odds ?? "-")}x</strong>（${Number(matchedCombo.totalAmount || 0).toLocaleString()} pt / ${Number(matchedCombo.betCount || 0)}口）`
                                : `この組み合わせへのベット：<strong>0 pt</strong>（的中者なし → キャリーオーバー）`}
                        </div>
                    ` : ""}
                `;

                rankSlotsBox.querySelector("[data-host-reset-ranks]")?.addEventListener("click", () => {
                    selectedAnswerRanks = Array(rankCount).fill(null);
                    activeAnswerRankSlot = 0;
                    renderOdds();
                });

                rankSlotsBox.querySelectorAll("[data-host-clear-slot]").forEach(btn => {
                    btn.addEventListener("click", (event) => {
                        event.stopPropagation();
                        const slotIdx = Number(btn.dataset.hostClearSlot);
                        if (!Number.isInteger(slotIdx)) return;
                        selectedAnswerRanks[slotIdx] = null;
                        activeAnswerRankSlot = slotIdx;
                        renderOdds();
                    });
                });

                rankSlotsBox.querySelectorAll("[data-host-rank-slot]").forEach(slotEl => {
                    slotEl.addEventListener("click", () => {
                        const slotIdx = Number(slotEl.dataset.hostRankSlot);
                        if (!Number.isInteger(slotIdx)) return;
                        activeAnswerRankSlot = slotIdx;
                        renderOdds();
                    });
                });
            } else {
                rankSlotsBox.classList.add("hidden");
                rankSlotsBox.innerHTML = "";
            }
        }

        const minNeeded = Math.max(2, rankCount);
        const participantShortage = state.status === "QUESTION_READY" &&
            state.choiceSource === "participants" &&
            choices.length < minNeeded;

        $("oddsBox").innerHTML = choices.map((choice, index) => {
            const assignedRank = selectedAnswerRanks.indexOf(index);
            const hasRank = assignedRank !== -1;
            const choiceText = choices[index] || `選択肢 ${index + 1}`;
            const content = `
                <span class="odds-choice-number">選択肢 ${index + 1}</span>
                <span class="odds-choice-text">${escapeHtml(choiceText)}</span>
                ${hasRank ? `<span class="rank-pill rank-${assignedRank + 1}">${assignedRank + 1}位</span>` : ""}
            `;
            return canSelectAnswer
                ? `<button type="button" class="odds-card answer-select ${hasRank ? `answer-selected rank-selected-${assignedRank + 1}` : ""}" data-answer-index="${index}" aria-pressed="${hasRank}">${content}</button>`
                : `<div class="odds-card ${hasRank ? `answer-selected rank-selected-${assignedRank + 1}` : ""}">${content}</div>`;
        }).join("") + (participantShortage
            ? `<p class="phase-notice">※ 参加者選択肢モード：現在 ${choices.length} 名選択中（「問題編集」タブで最低 ${minNeeded} 名の参加者を選択して保存してください）</p>`
            : "");

        if (canSelectAnswer && allFilled) {
            const summaryText = formatSelectionText(selectedAnswerRanks, choices);
            $("oddsBox").insertAdjacentHTML("beforeend", `
                <div class="answer-confirm-area">
                    <p>現在の正解候補：<strong>${escapeHtml(summaryText)}</strong></p>
                    <button type="button" class="answer-confirm-button" data-confirm-answer>
                        この順位で正解を確定
                    </button>
                </div>
            `);
        }

        $("oddsBox").querySelectorAll("[data-answer-index]").forEach(button => {
            button.addEventListener("click", () => {
                const index = Number(button.dataset.answerIndex);
                if (!canSelectAnswer || !Number.isInteger(index) || index < 0 || index >= choices.length) return;
                const existingRank = selectedAnswerRanks.indexOf(index);
                if (existingRank !== -1) {
                    selectedAnswerRanks[existingRank] = null;
                    activeAnswerRankSlot = existingRank;
                } else {
                    const targetSlot = (Number.isInteger(activeAnswerRankSlot) && activeAnswerRankSlot >= 0 && activeAnswerRankSlot < rankCount)
                        ? activeAnswerRankSlot
                        : 0;
                    selectedAnswerRanks[targetSlot] = index;
                    const nextEmpty = selectedAnswerRanks.indexOf(null);
                    if (nextEmpty !== -1) {
                        activeAnswerRankSlot = nextEmpty;
                    }
                }
                renderOdds();
            });
        });

        $("oddsBox").querySelector("[data-confirm-answer]")?.addEventListener("click", () => {
            if (!allFilled) return;
            hostAction("setAnswer", [...selectedAnswerRanks]);
        });

        if (rankedOddsBox) {
            if (state.status !== "QUESTION_READY") {
                rankedOddsBox.classList.remove("hidden");
                rankedOddsBox.innerHTML = combos.length === 0
                    ? `<div class="ranked-odds-title">ベットされた組み合わせ（主催者専用）</div><p class="help">まだベットはありません。</p>`
                    : `
                        <div class="ranked-odds-title">ベットされた組み合わせ・オッズ（主催者専用）</div>
                        <ul class="ranked-odds-list">
                            ${combos.map((item, idx) => `
                                <li>
                                    <span class="ranked-odds-combo">${escapeHtml(formatSelectionText(item.choices, choices))}</span>
                                    <span class="ranked-odds-meta">${Number(item.totalAmount || 0).toLocaleString()} pt（${Number(item.betCount || 0)}口）</span>
                                    <strong class="ranked-odds-value">${escapeHtml(item.odds ?? "-")}x</strong>
                                    ${canSelectAnswer ? `<button type="button" class="secondary compact pick-combo-btn" data-pick-combo="${idx}">正解候補にセット</button>` : ""}
                                </li>
                            `).join("")}
                        </ul>
                    `;
                if (canSelectAnswer) {
                    rankedOddsBox.querySelectorAll("[data-pick-combo]").forEach(btn => {
                        btn.addEventListener("click", () => {
                            const combo = combos[Number(btn.dataset.pickCombo)];
                            if (!combo || !Array.isArray(combo.choices)) return;
                            selectedAnswerRanks = combo.choices.map(Number);
                            activeAnswerRankSlot = 0;
                            renderOdds();
                        });
                    });
                }
            } else {
                rankedOddsBox.classList.add("hidden");
                rankedOddsBox.innerHTML = "";
            }
        }
    }

    function renderRanking() {
        const ranking = $("ranking");
        if (state.status === "ANNOUNCING" && state.announcement) {
            const revealed = Array.isArray(state.announcement.revealed) ? state.announcement.revealed : [];
            if (revealed.length < lastAnnouncementRevealCount) {
                lastAnnouncementRevealCount = 0;
                announcementSpotlight = null;
                clearTimeout(announcementSpotlightTimer);
            }
            if (revealed.length > lastAnnouncementRevealCount) {
                const newest = revealed[revealed.length - 1];
                announcementSpotlight = Number(newest.rank) <= Number(state.announcement.topN || 0) ? newest : null;
                lastAnnouncementRevealCount = revealed.length;
                clearTimeout(announcementSpotlightTimer);
                // 上位者の個別発表中は、次の発表操作まで対象者だけを表示し続ける。
            }
            // 個別紹介中は紹介対象者だけを表示し、他の順位は一時的に隠す。
            if (announcementSpotlight) {
                const person = announcementSpotlight;
                ranking.classList.add("announcement-spotlight-mode");
                // 豪華な個別発表演出は参加者画面に限定。主催者画面は進行確認用の簡潔な表示にする。
                ranking.innerHTML = `
                    <li class="announcement-spotlight-card ${Number(person.rank) <= Number(state.announcement.topN || 0) ? "announcement-top-rank" : ""}">
                        <span class="announcement-rank">${Number(person.rank)}位</span>
                        <strong>No.${escapeHtml(person.participantNumber)} ${escapeHtml(person.name || "")}</strong>
                        <span>${Number(person.points || 0).toLocaleString()} pt</span>
                        ${person.comment ? `<p>${escapeHtml(person.comment)}</p>` : ""}
                    </li>`;
            } else {
                ranking.classList.remove("announcement-spotlight-mode");
                // 新しく発表された順位を上側へ追加。常に上位順位が上に並ぶ。
                ranking.innerHTML = revealed.slice().sort((a, b) => Number(a.rank) - Number(b.rank)).map(person => `
                    <li class="announcement-ranking-entry ${Number(person.rank) <= Number(state.announcement.topN || 0) ? "announcement-top-rank" : ""}">
                        <span class="announcement-rank">${Number(person.rank)}位</span>
                        <span class="rank-name">No.${escapeHtml(person.participantNumber)} ${escapeHtml(person.name || "")}</span>
                        <span class="rank-points">${Number(person.points || 0).toLocaleString()} pt</span>
                        ${person.comment ? `<p>${escapeHtml(person.comment)}</p>` : ""}
                    </li>`).join("");
            }
        } else {
            clearTimeout(announcementSpotlightTimer);
            announcementSpotlight = null;
            lastAnnouncementRevealCount = 0;
            ranking.classList.remove("announcement-spotlight-mode");
            const participants = rankParticipants(state.participants);
            ranking.innerHTML = participants.map((participant, index) => {
                const rank = ordinalRank(participants, index);
                return `
                <li>
                    <span class="rank-number">${rank}位</span>
                    <span class="rank-name">No.${escapeHtml(participant.number)} ${escapeHtml(participant.name || "")}</span>
                    <span class="rank-points">${Number(participant.points || 0).toLocaleString()} pt</span>
                </li>`;
            }).join("");
        }

    }

    function renderResult() {
        // 内部処理用の結果オブジェクトを主催者画面にJSON形式で露出させない。
        const result = $("result");
        if (result) result.textContent = "";
    }

    function renderControls() {
        const isFinalWaiting = state.status === "FINAL_WAITING" && state.round >= state.config.rounds;
        const isFinalResult = state.status === "RESULT" && state.round >= state.config.rounds;
        const externalSelected = isFinalWaiting && state.announcementMode === "external";
        const inAppPrepared = isFinalWaiting && state.announcementMode === "in_app";
        const announcementDone = state.status === "ANNOUNCING" && state.announcement &&
            !state.announcement.autoPaused &&
            Number(state.announcement.autoBatchesRemaining || 0) === 0 &&
            Number(state.announcement.pendingCount || 0) === 0;

        const controls = (ACTIONS[state.status] || [])
            .filter(([, action]) => {
                const isFinalRound = state.round >= state.config.rounds;
                if (action === "next") return !isFinalRound;
                if (action === "finish" || action === "prepareAnnouncement" || action === "startAnnouncement") return isFinalRound;
                return true;
            });

        if (announcementDone) {
            controls.push(["全体ランキングを表示", "publishFinalResults"]);
        } else if (externalSelected) {
            controls.push(["最終結果を参加者に公開", "publishFinalResults"]);
        }

        $("hostButtons").innerHTML = controls.map(([text, action]) => `
            <button type="button" data-host-action="${escapeHtml(action)}">${escapeHtml(text)}</button>
        `).join("");

        $("hostButtons").querySelectorAll("[data-host-action]").forEach(button => {
            button.addEventListener("click", () => hostAction(button.dataset.hostAction));
        });
        const announcementPanel = $("announcementControls");
        // 最終問題の結果確定後は、主催者が明示的に開始するまでランキング発表を待機する。
        announcementPanel?.classList.toggle("hidden", !state);
        const showModeChoice = isFinalResult || (isFinalWaiting && !state.announcementMode);
        $("announcementStartControls")?.classList.toggle("hidden", !(showModeChoice || inAppPrepared));
        $("startAnnouncementBtn")?.classList.toggle("hidden", !(showModeChoice || inAppPrepared));
        if ($("startAnnouncementBtn")) {
            $("startAnnouncementBtn").disabled = !(inAppPrepared || showModeChoice);
            $("startAnnouncementBtn").style.pointerEvents = (inAppPrepared || showModeChoice) ? "auto" : "none";
        }
        $("externalAnnouncementBtn")?.classList.toggle("hidden", !isFinalResult);
        $("externalAnnouncementControls")?.classList.toggle("hidden", !externalSelected);
        $("announcementModeStatus").textContent = inAppPrepared
            ? "最終結果発表画面です。ランキングはまだ表示されていません。準備ができたら「ランキング発表開始」を押してください。"
            : "発表方式を選択してください。";
        if (inAppPrepared) $("startAnnouncementBtn").textContent = "ランキング発表開始";
        else $("startAnnouncementBtn").textContent = "最終結果発表画面へ";
        $("announcementLiveControls")?.classList.toggle("hidden", state.status !== "ANNOUNCING");
        $("announcementSetup")?.classList.toggle("hidden", false);
        renderAnnouncementCommentPresets();
        if (state.status === "ANNOUNCING" && state.announcement) {
            const done = state.announcement.revealed?.length || 0;
            const remaining = Number(state.announcement.pendingCount || 0);
            const total = done + remaining;
            const automaticRemaining = Number(state.announcement.autoBatchesRemaining || 0);
            const paused = Boolean(state.announcement.autoPaused);
            const allIndividualDone = !paused && automaticRemaining === 0 && remaining === 0;
            $("announcementProgress").textContent = paused
                ? `10人の発表が完了しました（残り ${remaining} 人）。次のグループへ進めます。`
                : (allIndividualDone
                    ? "個別発表がすべて終了しました。全体ランキングを表示できます。"
                    : `発表済み ${done} / ${total} 人（残り ${remaining} 人）`);
            $("revealNextBtn").textContent = paused ? "次の10人を発表" : "次の上位者を発表";
            $("revealNextBtn").classList.toggle("hidden", allIndividualDone);
            // 自動発表グループが残っている間だけ手動ボタンを無効化する。
            // 最終グループ終了後は個別発表（pending）が残っていれば操作可能にする。
            $("revealNextBtn").disabled = paused
                ? false
                : (automaticRemaining > 0 || remaining === 0);
            $("publishAnnouncementBtn")?.classList.toggle("hidden", !allIndividualDone);
            if ($("publishAnnouncementBtn")) {
                $("publishAnnouncementBtn").disabled = !allIndividualDone;
            }
        } else {
            $("publishAnnouncementBtn")?.classList.add("hidden");
        }
    }

    function hostAction(action, selectedAnswer) {
        let answer;
        let durationSeconds;
        const topN = Number($("announcementTopN")?.value || 10);
        const autoUntilRank = Number($("announcementAutoUntilRank")?.value || 10);
        const comments = {};
        document.querySelectorAll("[data-announcement-comment-rank]").forEach(input => {
            comments[String(input.dataset.announcementCommentRank)] = input.value || "";
        });

        if (action === "closeBetting") {
            durationSeconds = Number(state.questionBetDurationSeconds || 10);
        }

        if (action === "setAnswer") {
            const rankCount = Math.max(1, Number(state?.rankCount) || 1);
            const choices = state.questionChoices || [];
            if (rankCount === 1) {
                answer = Number(selectedAnswer);
                if (!Number.isInteger(answer) || answer < 0 || answer >= choices.length) {
                    $("hostMessage").textContent = "正解候補を選択してください。";
                    return;
                }
            } else {
                if (
                    !Array.isArray(selectedAnswer) ||
                    selectedAnswer.length !== rankCount ||
                    selectedAnswer.some(idx => !Number.isInteger(idx) || idx < 0 || idx >= choices.length) ||
                    new Set(selectedAnswer).size !== rankCount
                ) {
                    $("hostMessage").textContent = `1位〜${rankCount}位まで重複なく正解候補を選択してください。`;
                    return;
                }
                answer = selectedAnswer.map(Number);
            }
        }

        socket.emit("host", { hostToken, action, answer, durationSeconds, topN, autoUntilRank, comments }, (response) => {
            const choices = state?.questionChoices || [];
            const answerLabel = action === "setAnswer"
                ? formatSelectionText(answer, choices)
                : "";
            $("hostMessage").textContent = response?.ok
                ? (action === "setAnswer" ? `正解を「${answerLabel}」に設定しました。` : "操作を反映しました。")
                : (response?.error || "操作に失敗しました。");
            if (!response?.ok && action === "setAnswer") {
                renderOdds();
            }

            // 結果確定時に自動ダウンロード
            if (action === "saveAnnouncementSettings" && response?.ok) {
                $("announcementSettingsStatus").textContent = "JSONに保存しました。";
                lastAnnouncementSettingsKey = JSON.stringify(response.announcementSettings || {});
            }
            if (action === "startAnnouncement" && response?.ok) {
                clearTimeout(autoAnnouncementTimer);
                scheduleAutoAnnouncementBatch();
            }
            if ((action === "revealAutoBatch" || action === "continueAutoAnnouncement") && response?.ok) {
                scheduleAutoAnnouncementBatch();
            }
            if (action === "finalize" && response?.ok) {
                setTimeout(() => {
                    downloadCurrentRoundCsv();
                }, 300);
            }
        });
    }

    function syncAnnouncementSettings(settings) {
        if (!settings || typeof settings !== "object") return;
        const key = JSON.stringify(settings);
        if (key === lastAnnouncementSettingsKey) return;
        lastAnnouncementSettingsKey = key;
        const topNInput = $("announcementTopN");
        if (topNInput) topNInput.value = String(settings.topN || 10);
        const container = $("announcementCommentPresets");
        if (container) {
            const count = Math.max(1, Math.min(100, Number(settings.topN) || 10));
            container.innerHTML = Array.from({ length: count }, (_, index) => {
                const rank = index + 1;
                return `<label>${rank}位発表時のコメント（任意）
                    <textarea data-announcement-comment-rank="${rank}" rows="2" maxlength="300" placeholder="${rank}位の発表コメントを入力">${escapeHtml(settings.comments?.[String(rank)] || "")}</textarea>
                </label>`;
            }).join("");
        }
    }

    function renderAnnouncementCommentPresets() {
        const container = $("announcementCommentPresets");
        if (!container) return;
        const count = Math.max(1, Math.min(100, Number($("announcementTopN")?.value || 10)));
        const existing = new Map();
        container.querySelectorAll("[data-announcement-comment-rank]").forEach(input => {
            existing.set(Number(input.dataset.announcementCommentRank), input.value);
        });
        container.innerHTML = Array.from({ length: count }, (_, index) => {
            const rank = index + 1;
            const saved = state?.announcementSettings?.comments?.[String(rank)] || "";
            return `<label>${rank}位発表時のコメント（任意）
                <textarea data-announcement-comment-rank="${rank}" rows="2" maxlength="300" placeholder="${rank}位の発表コメントを入力">${escapeHtml(existing.has(rank) ? existing.get(rank) : saved)}</textarea>
            </label>`;
        }).join("");
    }

    function scheduleAutoAnnouncementBatch() {
        if (autoAnnouncementTimer) {
            clearTimeout(autoAnnouncementTimer);
            autoAnnouncementTimer = null;
        }
        if (state?.status !== "ANNOUNCING" || !state?.announcement?.autoBatchesRemaining || state?.announcement?.autoPaused) return;
        autoAnnouncementTimer = setTimeout(() => {
            // 発火済みタイマーを必ず解除し、最終グループ後のボタン無効化を防ぐ。
            autoAnnouncementTimer = null;
            socket.emit("host", { hostToken, action: "revealAutoBatch" }, response => {
                if (!response?.ok) {
                    $("hostMessage").textContent = response?.error || "自動発表に失敗しました。";
                    renderControls();
                    return;
                }
                scheduleAutoAnnouncementBatch();
            });
        }, 500);
    }

    function playStateTransition(previous, current) {
        if (!previous || !current || previous.status === current.status && previous.round === current.round) return;
        if (current.status === "QUESTION_READY" && Number(current.round) === Number(current.config?.rounds) &&
            (previous.status === "LOBBY" || current.round !== previous.round)) {
            showFinalQuestionSpectacle(current);
        } else if (previous.status === "LOBBY" && current.status === "QUESTION_READY") {
            showSpectacle("DERBY START!", "年末抜き打ちテスト開幕！", "GAME ON");
        } else if (current.status === "QUESTION_READY" && current.round !== previous.round) {
            showSpectacle(`第${current.round}問！`, "次の問題を確認してください", "NEXT QUESTION");
        } else if (current.status === "BETTING" && previous.status === "QUESTION_READY") {
            showSpectacle("BET START!", "ベット受付スタート！", "PLACE YOUR BETS");
        } else if (current.status === "BETTING_CLOSING") {
            countdownAnimationEndsAt = Date.now() + 2300;
            showSpectacle("LAST BET!", "ベット締切まであと少し！", "FINAL COUNTDOWN");
        } else if (current.status === "BETTING_CLOSED") {
            showSpectacle("BET TIME OVER!", "ベット受付終了！", "NO MORE BETS");
        } else if (current.status === "RESULT") {
            showResultSpectacle(current, true);
        } else if (current.status === "FINAL_WAITING") {
            showSpectacle("FINAL RESULT", current.announcementMode === "in_app"
                ? "最終結果発表画面です。ランキング発表開始までお待ちください。"
                : "外部での結果発表が終わるまで、この画面でお待ちください。", "PLEASE WAIT");
        } else if (current.status === "ANNOUNCING") {
            showSpectacle("FINAL RANKING", "ここから最終結果を発表します！", "THE GRAND FINALE");
        } else if (current.status === "FINISHED") {
            showSpectacle("RESULT RELEASED", "参加者画面に最終ランキングを公開しました。", "FINAL RANKING");
        }
    }

    function showResultSpectacle(current) {
        const result = current.lastResult || {};
        const answerText = result.answerChoice || current.questionChoices?.[result.answer] || "正解";
        showSpectacle("正解発表！", `正解は「${answerText}」！`, "THE ANSWER");
        const overlay = $("showOverlay");
        overlay?.classList.remove("show-overlay-active");
        overlay?.classList.add("show-overlay-result");

        // 主催者画面では正解のみを演出表示し、参加者ごとの点数変動は表示しない。
        const details = $("showOverlayDetails");
        if (details) {
            details.classList.remove("visible");
            details.innerHTML = "";
        }
        clearTimeout(overlayTimer);
        overlayTimer = setTimeout(() => {
            $("showOverlay")?.classList.add("hidden");
            $("showOverlay")?.classList.remove("show-overlay-result");
        }, 9000);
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
                ? `<div class="final-question-carryover"><span>キャリーオーバー</span><strong>${carryover.toLocaleString()} pt</strong><b>この大金が最終問題の配当に上乗せ！</b></div>`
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

    async function loadQuestions() {
        if (!hostToken) return;
        try {
            const result = await api(`/api/host/${encodeURIComponent(hostToken)}/questions`);
            editableQuestions = (result.questions || []).map(item => ({
                question: item.question || "",
                choices: [...(item.choices || [])],
                choiceSource: item.choiceSource === "participants" ? "participants" : "custom",
                participantNumbers: Array.isArray(item.participantNumbers) ? item.participantNumbers.map(Number) : [],
                participantBetBonus: Math.max(0, Math.floor(Number(item.participantBetBonus) || 0)),
                rankCount: Math.max(1, Number(item.rankCount) || 1),
                betDurationSeconds: Number(item.betDurationSeconds || 10),
                oddsVisible: item.oddsVisible !== false
            }));
            renderQuestionEditor();
        } catch (error) { $("questionMessage").textContent = error.message; }
    }
    function lockedQuestionCount() {
        if (!state || state.status === "LOBBY") return 0;
        if (state.status === "QUESTION_READY") return Math.max(0, Number(state.round) - 1);
        return Math.max(0, Number(state.round) || 0);
    }
    function renderQuestionEditorState() {
        const editable = state && !["FINAL_WAITING", "FINISHED"].includes(state.status);
        const locked = lockedQuestionCount();
        $("questionEditorHelp").textContent = !editable
            ? "ゲームが終了したため問題は編集できません。"
            : (state.status === "BETTING"
                ? `問題${state.round}はベット受付中のため問題文・選択肢は変更できませんが、締切カウントダウン開始前まで制限時間は変更できます。`
                : state.status === "BETTING_CLOSING" || ["BETTING_CLOSED", "ANSWER_SET", "RESULT"].includes(state.status)
                    ? `問題1〜${locked}は締切カウントダウン開始後のため編集できません。`
                    : (locked === 0
                        ? "全ての問題を編集できます。各問題のベット締切時間は初期値10秒です。"
                        : `問題1〜${locked}は進行済みのため編集できません。問題${locked + 1}以降を編集できます。`));

        if ($("addNextQuestionBtn")) {
            $("addNextQuestionBtn").textContent = locked === 0
                ? "先頭に問題を追加"
                : `問題${locked + 1}として追加`;
            $("addNextQuestionBtn").disabled = ["FINAL_WAITING", "FINISHED"].includes(state?.status);
        }
        if ($("addQuestionBtn")) {
            $("addQuestionBtn").disabled = ["FINAL_WAITING", "FINISHED"].includes(state?.status);
        }
        if ($("saveQuestionsBtn")) {
            $("saveQuestionsBtn").disabled = ["FINAL_WAITING", "FINISHED"].includes(state?.status);
        }

        if (!editableQuestions.length) loadQuestions();
        else {
            if ($("questionEditor").querySelector("[data-question-index]")) syncEditorValues();
            renderQuestionEditor();
        }
    }

    function renderParticipantPickerHtml(item, qi, readOnly) {
        const allParticipants = [...(state?.allParticipants || state?.participants || [])]
            .sort((a, b) => Number(a.number) - Number(b.number));
        const selectedSet = new Set((item.participantNumbers || []).map(Number));
        const selectedCount = allParticipants.filter(p => selectedSet.has(Number(p.number))).length;
        const minChoices = Math.max(2, Number(item.rankCount) || 1);

        return `
            <div class="participant-picker" data-participant-picker="${qi}">
                <div class="participant-picker-header">
                    <span>選択肢にする参加者を選択（選択中: <strong data-selected-participant-count>${selectedCount}</strong> 名 / 最低 ${minChoices} 名必要）</span>
                    ${readOnly ? "" : `
                        <div class="participant-picker-actions">
                            <button type="button" class="secondary compact" data-select-joined-participants="${qi}">参加中を全選択</button>
                            <button type="button" class="secondary compact" data-select-all-participants="${qi}">全員選択</button>
                            <button type="button" class="secondary compact" data-clear-participants="${qi}">選択解除</button>
                        </div>
                    `}
                </div>
                ${allParticipants.length === 0
                    ? `<p class="help">まだ参加者がいません。参加者がログインするとここに表示されます。</p>`
                    : `<div class="participant-picker-grid">
                        ${allParticipants.map(p => {
                            const num = Number(p.number);
                            const checked = selectedSet.has(num);
                            const isJoined = p.joinedAt !== null;
                            return `
                                <label class="participant-pick-item ${checked ? "is-checked" : ""} ${isJoined ? "is-joined" : "is-unjoined"}">
                                    <input type="checkbox" data-participant-pick value="${num}" ${checked ? "checked" : ""} ${readOnly ? "disabled" : ""}>
                                    <span class="participant-pick-name">No.${escapeHtml(p.number)} ${escapeHtml(p.name)}</span>
                                    <span class="participant-pick-status ${isJoined ? "joined" : ""}">${isJoined ? "参加中" : "未ログイン"}</span>
                                </label>
                            `;
                        }).join("")}
                    </div>`}
            </div>
        `;
    }

    function renderQuestionEditor() {
        const locked = lockedQuestionCount();
        let html = "";

        editableQuestions.forEach((item, qi) => {
            const readOnly = qi < locked || (state?.status === "BETTING" && qi === Number(state.round) - 1);
            const durationReadOnly = qi < Math.max(0, Number(state?.round || 1) - 1) ||
                (qi === Number(state?.round || 1) - 1 && !["LOBBY", "QUESTION_READY", "BETTING"].includes(state?.status));
            const choiceSource = item.choiceSource === "participants" ? "participants" : "custom";
            const rankCount = Math.max(1, Number(item.rankCount) || 1);
            const isParticipantSource = choiceSource === "participants";

            // ロックされた問題の直後（これから出題される最初の位置）に割り込み追加ボタンを表示
            if (qi === locked && locked > 0) {
                html += `
                <div class="question-divider">
                    <button type="button" data-insert-question-at="${locked}" class="secondary">
                        ＋ ここに問題を追加（次の問題 ${locked + 1} として割り込み）
                    </button>
                </div>`;
            }

            html += `
            <section class="question-editor-item" data-question-index="${qi}">
                <h3>問題 ${qi + 1}${readOnly ? (state?.status === "BETTING" && qi === Number(state.round) - 1 ? "（問題内容ロック）" : "（編集ロック）") : ""}</h3>
                <label>問題文<textarea data-question-text maxlength="300" ${readOnly ? "disabled" : ""}>${escapeHtml(item.question)}</textarea></label>
                <div class="grid">
                    <label>解答形式
                        <select data-rank-count ${readOnly ? "disabled" : ""}>
                            <option value="1" ${rankCount === 1 ? "selected" : ""}>単一解答（1つ選択）</option>
                            <option value="2" ${rankCount === 2 ? "selected" : ""}>2連単（1位・2位を順番に選択）</option>
                            <option value="3" ${rankCount === 3 ? "selected" : ""}>3連単（1位〜3位を順番に選択）</option>
                        </select>
                    </label>
                    <label>選択肢の種類
                        <select data-choice-source ${readOnly ? "disabled" : ""}>
                            <option value="custom" ${choiceSource === "custom" ? "selected" : ""}>自由入力の選択肢</option>
                            <option value="participants" ${choiceSource === "participants" ? "selected" : ""}>参加者から選択（任意指定）</option>
                        </select>
                    </label>
                </div>
                <label class="bet-duration-field">ベット締切カウントダウン時間（秒）
                    <input type="number" data-bet-duration min="1" max="600" step="1" value="${Number(item.betDurationSeconds || 10)}" ${durationReadOnly ? "disabled" : ""}>
                    <small>初期値：10秒（1～600秒）。主催者が締切操作をした後、この秒数をカウントします。</small>
                </label>
                <label class="odds-visibility-field">
                    <input type="checkbox" data-odds-visible ${item.oddsVisible !== false ? "checked" : ""} ${readOnly ? "disabled" : ""}>
                    オッズを参加者・主催者画面に表示する
                    <small>チェックを外すと、参加者画面では倍率を非表示にします。主催者画面では常に倍率を確認できます。ベット受付・配当計算は通常どおり行います。</small>
                </label>
                ${isParticipantSource
                    ? `${renderParticipantPickerHtml(item, qi, readOnly)}
                       <label class="bet-duration-field">被ベットボーナス（ベットした人の数 × n点）
                           <input type="number" data-participant-bet-bonus min="0" max="100000" step="1" value="${Math.max(0, Math.floor(Number(item.participantBetBonus) || 0))}" ${readOnly ? "disabled" : ""}>
                           <small>結果確定時、その参加者を選択したベット人数 × 設定点数（n）をその参加者へ別途付与します（0で付与なし）。</small>
                       </label>`
                    : item.choices.map((choice, ci) => `
                    <div class="choice-edit-row">
                        <input data-choice-text maxlength="120" value="${escapeHtml(choice)}" aria-label="選択肢 ${ci + 1}" ${readOnly ? "disabled" : ""}>
                        ${readOnly ? "" : `<button type="button" data-remove-choice="${ci}" class="danger">削除</button>`}
                    </div>
                `).join("")}
                ${readOnly ? "" : `
                    <div class="question-editor-actions">
                        <button type="button" data-insert-before="${qi}" class="secondary">直前に問題を追加</button>
                        <button type="button" data-insert-after="${qi}" class="secondary">直後に問題を追加</button>
                        <button type="button" data-move-up="${qi}" class="secondary" ${qi === locked ? "disabled" : ""}>↑ 上へ移動</button>
                        <button type="button" data-move-down="${qi}" class="secondary" ${qi === editableQuestions.length - 1 ? "disabled" : ""}>↓ 下へ移動</button>
                        ${isParticipantSource ? "" : `<button type="button" data-add-choice class="secondary">選択肢を追加</button>`}
                        <button type="button" data-remove-question class="danger">問題を削除</button>
                    </div>
                `}
            </section>`;
        });

        // 未出題の問題が1問もない場合（全問題がロックされている状態）で、まだ終了していないとき
        if (locked >= editableQuestions.length && !["FINAL_WAITING", "FINISHED"].includes(state?.status)) {
            html += `
            <div class="question-divider">
                <button type="button" data-insert-question-at="${locked}" class="secondary">
                    ＋ 次の問題（問題 ${locked + 1}）を追加
                </button>
            </div>`;
        }

        $("questionEditor").innerHTML = html;
        if ($("addQuestionBtn")) $("addQuestionBtn").disabled = ["FINAL_WAITING", "FINISHED"].includes(state?.status);
        if ($("addNextQuestionBtn")) $("addNextQuestionBtn").disabled = ["FINAL_WAITING", "FINISHED"].includes(state?.status);
        if ($("saveQuestionsBtn")) $("saveQuestionsBtn").disabled = ["FINAL_WAITING", "FINISHED"].includes(state?.status);
    }

    function syncEditorValues() {
        $("questionEditor").querySelectorAll("[data-question-index]").forEach(section => {
            const i = Number(section.dataset.questionIndex);
            const choiceSource = section.querySelector("[data-choice-source]")?.value === "participants" ? "participants" : "custom";
            const rankCount = Math.max(1, Number(section.querySelector("[data-rank-count]")?.value) || 1);
            const choiceInputs = [...section.querySelectorAll("[data-choice-text]")];
            const choices = choiceInputs.length > 0
                ? choiceInputs.map(input => input.value)
                : [...(editableQuestions[i]?.choices || [])];
            const participantInputs = [...section.querySelectorAll("[data-participant-pick]")];
            const participantNumbers = participantInputs.length > 0
                ? [...new Set(participantInputs.filter(cb => cb.checked).map(cb => Number(cb.value)).filter(n => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b)
                : [...(editableQuestions[i]?.participantNumbers || [])];
            const participantBonusInput = section.querySelector("[data-participant-bet-bonus]");
            const participantBetBonus = participantBonusInput
                ? (participantBonusInput.value.trim() === "" ? 0 : Math.max(0, Math.floor(Number(participantBonusInput.value) || 0)))
                : Math.max(0, Math.floor(Number(editableQuestions[i]?.participantBetBonus) || 0));
            editableQuestions[i] = {
                question: section.querySelector("[data-question-text]").value,
                choices,
                choiceSource,
                participantNumbers,
                participantBetBonus,
                rankCount,
                betDurationSeconds: section.querySelector("[data-bet-duration]")
                    ? (section.querySelector("[data-bet-duration]").value.trim() === "" ? 10 : Number(section.querySelector("[data-bet-duration]").value))
                    : Number(editableQuestions[i]?.betDurationSeconds || 10),
                oddsVisible: section.querySelector("[data-odds-visible]")
                    ? section.querySelector("[data-odds-visible]").checked
                    : editableQuestions[i]?.oddsVisible !== false
            };
        });
    }

    function insertQuestion(index) {
        syncEditorValues();
        if (editableQuestions.length >= 100) {
            $("questionMessage").textContent = "問題数は最大100問です。";
            return;
        }
        const locked = lockedQuestionCount();
        const safeIndex = Math.max(locked, Math.min(editableQuestions.length, Number(index)));
        editableQuestions.splice(safeIndex, 0, {
            question: "",
            choices: ["", ""],
            choiceSource: "custom",
            participantNumbers: [],
            participantBetBonus: 0,
            rankCount: 1,
            betDurationSeconds: 10,
            oddsVisible: true
        });
        $("questionMessage").textContent = `問題 ${safeIndex + 1} を追加しました（「問題を保存」を押すまで反映されません）。`;
        renderQuestionEditor();

        setTimeout(() => {
            const el = $("questionEditor").querySelector(`[data-question-index="${safeIndex}"]`);
            el?.scrollIntoView({ behavior: "smooth", block: "center" });
            el?.querySelector("textarea")?.focus();
        }, 50);
    }

    function addQuestion() {
        insertQuestion(editableQuestions.length);
    }

    function addNextQuestion() {
        insertQuestion(lockedQuestionCount());
    }

    function handleEditorChange(event) {
        const target = event.target;
        if (!target) return;
        const section = target.closest("[data-question-index]");
        if (!section) return;
        const qi = Number(section.dataset.questionIndex);

        if (target.matches("[data-participant-pick]")) {
            syncEditorValues();
            const labelEl = target.closest(".participant-pick-item");
            if (labelEl) labelEl.classList.toggle("is-checked", target.checked);
            const countEl = section.querySelector("[data-selected-participant-count]");
            if (countEl) {
                countEl.textContent = String((editableQuestions[qi]?.participantNumbers || []).length);
            }
            return;
        }

        if (!target.matches("[data-choice-source], [data-rank-count]")) return;
        syncEditorValues();
        const item = editableQuestions[qi];
        if (!item) return;
        const minChoices = Math.max(2, Number(item.rankCount) || 1);
        if (item.choiceSource === "custom") {
            while (item.choices.length < minChoices && item.choices.length < 10) {
                item.choices.push("");
            }
        }
        renderQuestionEditor();
    }

    function handleEditorClick(event) {
        const target = event.target;
        if (!target) return;

        if (target.matches("[data-insert-question-at]")) {
            const at = Number(target.dataset.insertQuestionAt);
            insertQuestion(at);
            return;
        }

        const section = target.closest("[data-question-index]");
        if (!section) return;
        const qi = Number(section.dataset.questionIndex);
        syncEditorValues();
        const locked = lockedQuestionCount();
        if (qi < locked) return;

        if (target.matches("[data-select-joined-participants]")) {
            const joined = (state?.allParticipants || state?.participants || [])
                .filter(p => p.joinedAt !== null)
                .map(p => Number(p.number));
            editableQuestions[qi].participantNumbers = [...new Set(joined)].sort((a, b) => a - b);
            renderQuestionEditor();
            return;
        }
        if (target.matches("[data-select-all-participants]")) {
            const all = (state?.allParticipants || state?.participants || [])
                .map(p => Number(p.number));
            editableQuestions[qi].participantNumbers = [...new Set(all)].sort((a, b) => a - b);
            renderQuestionEditor();
            return;
        }
        if (target.matches("[data-clear-participants]")) {
            editableQuestions[qi].participantNumbers = [];
            renderQuestionEditor();
            return;
        }

        if (target.matches("[data-insert-before]")) {
            insertQuestion(qi);
            return;
        }
        if (target.matches("[data-insert-after]")) {
            insertQuestion(qi + 1);
            return;
        }
        if (target.matches("[data-move-up]")) {
            if (qi > locked) {
                const [item] = editableQuestions.splice(qi, 1);
                editableQuestions.splice(qi - 1, 0, item);
                $("questionMessage").textContent = "";
                renderQuestionEditor();
            }
            return;
        }
        if (target.matches("[data-move-down]")) {
            if (qi < editableQuestions.length - 1) {
                const [item] = editableQuestions.splice(qi, 1);
                editableQuestions.splice(qi + 1, 0, item);
                $("questionMessage").textContent = "";
                renderQuestionEditor();
            }
            return;
        }
        if (target.matches("[data-add-choice]")) {
            if (editableQuestions[qi].choices.length >= 10) {
                $("questionMessage").textContent = "選択肢は最大10個です。";
                return;
            }
            editableQuestions[qi].choices.push("");
        } else if (target.matches("[data-remove-choice]")) {
            const minChoices = Math.max(2, Number(editableQuestions[qi].rankCount) || 1);
            if (editableQuestions[qi].choices.length <= minChoices) {
                $("questionMessage").textContent = `選択肢は${minChoices}個以上必要です。`;
                return;
            }
            editableQuestions[qi].choices.splice(Number(target.dataset.removeChoice), 1);
        } else if (target.matches("[data-remove-question]")) {
            if (editableQuestions.length <= 1) {
                $("questionMessage").textContent = "問題は1問以上必要です。";
                return;
            }
            editableQuestions.splice(qi, 1);
        } else {
            return;
        }
        $("questionMessage").textContent = "";
        renderQuestionEditor();
    }

    async function parseQuestionsJsonFile(file) {
        if (file.size > 2 * 1024 * 1024) {
            throw new Error("JSONファイルは2MB以下にしてください。");
        }
        const fileText = (await file.text()).replace(/^\uFEFF/, "");
        let parsed;
        try {
            parsed = JSON.parse(fileText);
        } catch {
            throw new Error("JSONの構文が正しくありません。ファイルの内容を確認してください。");
        }
        if (!parsed || !Array.isArray(parsed.questions) || parsed.questions.length < 1 || parsed.questions.length > 100) {
            throw new Error("JSONの形式が正しくありません。questions 配列に1～100問を設定してください。");
        }
        return parsed.questions.map((item, index) => {
            if (!item || typeof item !== "object" || Array.isArray(item)) {
                throw new Error(`問題${index + 1}の形式が正しくありません。`);
            }
            return {
                question: String(item.question || ""),
                choices: Array.isArray(item.choices) ? item.choices.map(value => String(value ?? "")) : [],
                choiceSource: item.choiceSource === "participants" ? "participants" : "custom",
                participantNumbers: Array.isArray(item.participantNumbers) ? item.participantNumbers.map(Number) : [],
                participantBetBonus: Math.max(0, Math.floor(Number(item.participantBetBonus) || 0)),
                rankCount: Math.max(1, Number(item.rankCount) || 1),
                betDurationSeconds: Number(item.betDurationSeconds || 10),
                oddsVisible: item.oddsVisible !== false
            };
        });
    }

    async function importQuestionsJson() {
        const input = $("questionsJsonFile");
        const file = input?.files?.[0];
        if (!file) {
            $("questionMessage").textContent = "読み込むJSONファイルを選択してください。";
            return;
        }
        if (file.size > 2 * 1024 * 1024) {
            $("questionMessage").textContent = "JSONファイルは2MB以下にしてください。";
            return;
        }
        try {
            const imported = await parseQuestionsJsonFile(file);
            editableQuestions = imported;
            renderQuestionEditor();
            $("questionMessage").textContent = `${file.name} から${imported.length}問を読み込みました。内容を確認して「問題を保存」を押してください。`;
        } catch (error) {
            $("questionMessage").textContent = error instanceof SyntaxError
                ? "JSONの構文が正しくありません。ファイルの内容を確認してください。"
                : (error.message || "JSONファイルを読み込めませんでした。");
        }
    }

    function saveQuestions() {
        syncEditorValues();
        $("saveQuestionsBtn").disabled = true;
        socket.emit("host", { hostToken, action: "saveQuestions", questions: editableQuestions }, response => {
            $("saveQuestionsBtn").disabled = false;
            $("questionMessage").textContent = response?.ok
                ? `問題を保存しました（${editableQuestions.length}問）。`
                : (response?.error || "問題を保存できませんでした。");
            if (response?.ok) loadQuestions();
        });
    }

    async function copyParticipantUrl() {
        if (!participantUrl) {
            $("hostMessage").textContent = "参加URLがありません。";
            return;
        }

        try {
            await navigator.clipboard.writeText(participantUrl);
            $("hostMessage").textContent = "参加URLをコピーしました。";
        } catch {
            $("hostMessage").textContent = "URLを選択してコピーしてください。";
        }
    }

    async function copyParticipantsPageUrl() {
        if (!participantsPageUrl) {
            $("hostMessage").textContent = "参加者一覧URLがありません。";
            return;
        }
        try {
            await navigator.clipboard.writeText(participantsPageUrl);
            $("hostMessage").textContent = "参加者一覧URLをコピーしました。";
        } catch {
            $("hostMessage").textContent = "参加者一覧URLを選択してコピーしてください。";
        }
    }
})();
