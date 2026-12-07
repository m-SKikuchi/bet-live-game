import express from "express";
import http from "http";
import { Server } from "socket.io";
import QRCode from "qrcode";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, "data"));
const PUBLIC_DIR = path.join(__dirname, "public");
const QUESTIONS_FILE = path.join(__dirname, "questions.json");
const ROOMS_FILE = path.join(DATA_DIR, "rooms.json");
const PARTICIPANTS_FILE = path.join(DATA_DIR, "participant-data.json");
const ANNOUNCEMENT_SETTINGS_FILE = path.join(__dirname, "announcement-settings.json");
const PROGRESS_DIR = path.join(DATA_DIR, "progress");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(PROGRESS_DIR, { recursive: true });

function loadQuestions() {
    let data;

    try {
        data = JSON.parse(fs.readFileSync(QUESTIONS_FILE, "utf8"));
    } catch (error) {
        throw new Error(`questions.json を読み込めません: ${error.message}`);
    }

    if (!Array.isArray(data.questions) || data.questions.length === 0) {
        throw new Error("questions.json に問題がありません");
    }

    return normalizeQuestions(data.questions);
}

function normalizeQuestions(items) {
    if (!Array.isArray(items) || items.length < 1 || items.length > 100) {
        throw new Error("問題は1問以上100問以下にしてください");
    }
    return items.map((item, index) => {
        const question = String(item?.question ?? "").trim().slice(0, 300);
        if (!question) throw new Error(`問題${index + 1}の問題文を入力してください`);

        const choiceSource = item?.choiceSource === "participants" ? "participants" : "custom";

        let rankCount = 1;
        if (item?.rankCount !== undefined && item?.rankCount !== null && item?.rankCount !== "") {
            rankCount = Number(item.rankCount);
            if (!Number.isInteger(rankCount) || rankCount < 1 || rankCount > 5) {
                throw new Error(`問題${index + 1}の解答順位数は1～5の整数にしてください`);
            }
        }

        let choices = [];
        let participantNumbers = [];
        let participantBetBonus = 0;
        if (choiceSource === "custom") {
            choices = Array.isArray(item?.choices)
                ? item.choices.map(choice => String(choice ?? "").trim().slice(0, 120))
                : [];
            const minChoices = Math.max(2, rankCount);
            if (choices.length < minChoices || choices.length > 10 || choices.some(choice => !choice)) {
                throw new Error(`問題${index + 1}の選択肢は${minChoices}個以上10個以下にしてください`);
            }
        } else {
            participantNumbers = Array.isArray(item?.participantNumbers)
                ? [...new Set(item.participantNumbers.map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b)
                : [];
            if (item?.participantBetBonus !== undefined && item?.participantBetBonus !== null && item?.participantBetBonus !== "") {
                participantBetBonus = Number(item.participantBetBonus);
                if (!Number.isInteger(participantBetBonus) || participantBetBonus < 0 || participantBetBonus > 100000) {
                    throw new Error(`問題${index + 1}の被ベットボーナスは0～100000の整数にしてください`);
                }
            }
        }

        let betDurationSeconds = 10;
        if (item?.betDurationSeconds !== undefined && item?.betDurationSeconds !== null && item?.betDurationSeconds !== "") {
            betDurationSeconds = Number(item.betDurationSeconds);
            if (!Number.isInteger(betDurationSeconds) || betDurationSeconds < 1 || betDurationSeconds > 600) {
                throw new Error(`問題${index + 1}のベット締切時間は1～600秒の整数にしてください`);
            }
        }
        const oddsVisible = item?.oddsVisible === undefined ? true : Boolean(item.oddsVisible);
        return { id: index + 1, question, choices, choiceSource, participantNumbers, participantBetBonus, rankCount, betDurationSeconds, oddsVisible };
    });
}

const questionBank = loadQuestions();

function createId(bytes = 24) {
    return crypto.randomBytes(bytes).toString("base64url");
}

function createRoomCode() {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    return Array.from(
        { length: 6 },
        () => chars[crypto.randomInt(chars.length)]
    ).join("");
}

function createUniqueRoomCode() {
    let code;
    do {
        code = createRoomCode();
    } while (rooms[code]);
    return code;
}

function cleanName(value) {
    return String(value ?? "").trim().replace(/[<>]/g, "").slice(0, 24);
}

function cleanDataName(value) {
    return String(value ?? "").trim().replace(/[<>]/g, "").slice(0, 40);
}

function normalizeRoomCode(value) {
    return String(value ?? "").trim().toUpperCase();
}

function readJson(file, fallback) {
    try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
        if (error.code !== "ENOENT") {
            console.error(`JSON読み込みエラー (${file}):`, error.message);
        }
        return fallback;
    }
}

// 一時ファイル経由で保存し、書き込み途中のJSON破損を避ける
function writeJson(file, value) {
    const temporaryFile = `${file}.tmp`;
    fs.writeFileSync(temporaryFile, JSON.stringify(value, null, 2), "utf8");
    fs.renameSync(temporaryFile, file);
}

function normalizeAnnouncementSettings(value = {}) {
    const topN = Math.max(1, Math.min(100, Math.floor(Number(value.topN) || 10)));
    const comments = {};
    if (value.comments && typeof value.comments === "object" && !Array.isArray(value.comments)) {
        for (const [key, comment] of Object.entries(value.comments)) {
            const rank = Number(key);
            if (Number.isInteger(rank) && rank >= 1 && rank <= 100) {
                comments[String(rank)] = String(comment ?? "").slice(0, 300);
            }
        }
    }
    return { topN, comments };
}

function loadAnnouncementSettings() {
    let data;
    try {
        data = JSON.parse(fs.readFileSync(ANNOUNCEMENT_SETTINGS_FILE, "utf8"));
    } catch (error) {
        throw new Error(`announcement-settings.json を読み込めません: ${error.message}`);
    }
    return normalizeAnnouncementSettings(data);
}

// questions.json と同じく、プロジェクト直下の管理対象JSONを初期設定として読み込む。
// 起動時にファイルを自動生成・上書きしない。
let announcementSettings = loadAnnouncementSettings();

let rooms = readJson(ROOMS_FILE, {});
let participantStore = readJson(PARTICIPANTS_FILE, {
    nextNumber: 1,
    dataSets: {}
});

function saveAll() {
    writeJson(ROOMS_FILE, rooms);
    writeJson(PARTICIPANTS_FILE, participantStore);
}

function migrateData() {
    participantStore.nextNumber = Math.max(
        1,
        Number(participantStore.nextNumber) || 1
    );
    participantStore.dataSets ||= {};

    for (const dataSet of Object.values(participantStore.dataSets)) {
        dataSet.members ||= {};
        dataSet.name ||= "名称未設定";
    }

    for (const room of Object.values(rooms)) {
        room.participants ||= {};
        room.bets ||= [];
        room.usedKeys ||= {};
        room.carryover = Number(room.carryover ?? room.jackpot) || 0;
        room.participantDataId ||= null;
        delete room.jackpot;

        room.bettingDeadlineAt = Number(room.bettingDeadlineAt) || null;
        room.bettingCountdownStartsAt = Number(room.bettingCountdownStartsAt) || null;
        if (room.status === "BETTING_CLOSING" && !room.bettingCountdownStartsAt && room.bettingDeadlineAt) {
            room.bettingCountdownStartsAt = Math.min(Date.now(), room.bettingDeadlineAt);
        }

        room.config ||= {};
        room.questions = Array.isArray(room.questions) && room.questions.length ? normalizeQuestions(room.questions) : structuredClone(questionBank);
        room.round = Math.min(
            room.questions.length,
            Math.max(1, Number(room.round) || 1)
        );
        room.roundChoices = Array.isArray(room.roundChoices) ? room.roundChoices : null;
        room.roundChoiceParticipantNumbers = Array.isArray(room.roundChoiceParticipantNumbers) ? room.roundChoiceParticipantNumbers : null;
        room.config.rounds = room.questions.length;
        room.config.initialPoints = Math.max(
            1,
            Math.floor(Number(room.config.initialPoints) || 100)
        );
        room.config.choices = getCurrentChoices(room).length || 2;
        room.config.maxBet = Number.isSafeInteger(Number(room.config.maxBet)) && Number(room.config.maxBet) > 0
            ? Number(room.config.maxBet)
            : null;
    }

    saveAll();
}

migrateData();

function roomByHost(hostToken) {
    return Object.values(rooms).find(room => room.hostToken === hostToken);
}

const ROOM_ADMIN_PASSWORD = "admin";

function isValidRoomAdminPassword(candidate) {
    const suppliedBuffer = Buffer.from(String(candidate || ""));
    const expectedBuffer = Buffer.from(ROOM_ADMIN_PASSWORD);
    return suppliedBuffer.length === expectedBuffer.length &&
        crypto.timingSafeEqual(suppliedBuffer, expectedBuffer);
}

function requireRoomAdmin(request, response, next) {
    if (!isValidRoomAdminPassword(request.get("x-room-admin-password"))) {
        return response.status(401).json({ error: "管理パスワードが正しくありません。" });
    }
    next();
}

function removeRoom(roomCode) {
    const room = rooms[roomCode];
    if (!room) return false;
    const timer = bettingCloseTimers.get(roomCode);
    if (timer) clearTimeout(timer);
    bettingCloseTimers.delete(roomCode);
    io.to(roomCode).emit("roomDeleted", { error: "このルームは主催者によって削除されました。" });
    io.in(roomCode).disconnectSockets(true);
    io.in(`${roomCode}:host`).disconnectSockets(true);
    delete rooms[roomCode];
    return true;
}

function removeRoomRuntimeFiles(roomCode) {
    if (!fs.existsSync(PROGRESS_DIR)) return;
    const prefix = `room_${roomCode}_`;
    for (const fileName of fs.readdirSync(PROGRESS_DIR)) {
        if (fileName.startsWith(prefix) && fileName.endsWith(".json")) {
            fs.rmSync(path.join(PROGRESS_DIR, fileName), { force: true });
        }
    }
}

function removeRoomAndUnusedDataSet(roomCode) {
    const room = rooms[roomCode];
    if (!room) return false;
    removeRoom(roomCode);
    removeRoomRuntimeFiles(roomCode);

    // 他のルームで使用されていない参加者データセットは、ルーム削除と同時に削除する。
    for (const [id] of Object.entries(participantStore.dataSets || {})) {
        if (!Object.values(rooms).some(item => item.participantDataId === id)) {
            delete participantStore.dataSets[id];
        }
    }
    if (Object.keys(rooms).length === 0 && Object.keys(participantStore.dataSets).length === 0) {
        participantStore.nextNumber = 1;
    }
    return true;
}

function resetAllRuntimeData() {
    if (DATA_DIR === __dirname || DATA_DIR === path.parse(DATA_DIR).root) {
        throw new Error("DATA_DIR の指定が安全ではないため、データ初期化を中止しました。");
    }
    for (const roomCode of Object.keys(rooms)) removeRoom(roomCode);
    rooms = {};
    participantStore = { nextNumber: 1, dataSets: {} };

    // 初回起動時と同じ空のランタイムデータ領域に戻す。questions.json等の設定ファイルは保持する。
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.mkdirSync(PROGRESS_DIR, { recursive: true });
    saveAll();
}

function participantByNumber(room, number) {
    return Object.values(room.participants).find(
        participant => Number(participant.number) === Number(number)
    ) || null;
}

function dataSetSummaries() {
    return Object.values(participantStore.dataSets)
        .filter(dataSet => !dataSet.temporary)
        .map(dataSet => ({
            id: dataSet.id,
            name: dataSet.name,
            memberCount: Object.keys(dataSet.members).length
        }))
        .sort((a, b) => a.name.localeCompare(b.name, "ja"));
}

function createDataSet(name, temporary = false) {
    const dataSet = {
        id: createId(10),
        name: name || "空の参加者データ",
        temporary,
        members: {},
        createdAt: Date.now()
    };
    participantStore.dataSets[dataSet.id] = dataSet;
    return dataSet;
}

function addMasterParticipant(dataSet, name) {
    const number = participantStore.nextNumber++;
    const member = { number, name, createdAt: Date.now() };
    dataSet.members[String(number)] = member;
    return member;
}

function importDataSetMembers(room, dataSet) {
    for (const member of Object.values(dataSet.members)) {
        room.participants[String(member.number)] = {
            number: member.number,
            name: member.name,
            points: room.config.initialPoints,
            joinedAt: null
        };
    }
}

function getRoundBetTotal(room) {
    return room.bets.reduce((total, bet) => total + bet.amount, 0);
}

function isFinalRound(room) {
    return room.round === room.config.rounds;
}

function getCurrentQuestion(room) {
    const question = room.questions[room.round - 1];
    if (!question) {
        throw new Error(`問題が見つかりません。ラウンド: ${room.round}`);
    }
    return question;
}

function getRankCount(question) {
    return Math.max(1, Number(question?.rankCount) || 1);
}

function formatParticipantChoice(participant) {
    return `No.${participant.number} ${participant.name}`;
}

function getAllParticipantsSorted(room) {
    return Object.values(room.participants || {})
        .sort((a, b) => Number(a.number) - Number(b.number));
}

function getSelectedParticipantsForQuestion(room, question) {
    if (question?.choiceSource !== "participants") return [];
    const selectedSet = new Set(
        Array.isArray(question.participantNumbers)
            ? question.participantNumbers.map(Number)
            : []
    );
    return getAllParticipantsSorted(room)
        .filter(participant => selectedSet.has(Number(participant.number)));
}

function getChoiceParticipantNumbers(room) {
    const question = getCurrentQuestion(room);
    if (question?.choiceSource !== "participants") return [];
    if (!["LOBBY", "QUESTION_READY"].includes(room.status) && Array.isArray(room.roundChoiceParticipantNumbers)) {
        return room.roundChoiceParticipantNumbers.map(Number);
    }
    return getSelectedParticipantsForQuestion(room, question).map(p => Number(p.number));
}

function resolveChoicesForQuestion(room, question) {
    if (question?.choiceSource === "participants") {
        return getSelectedParticipantsForQuestion(room, question).map(formatParticipantChoice);
    }
    return [...(question?.choices || [])];
}

function getCurrentChoices(room) {
    const question = getCurrentQuestion(room);
    if (!["LOBBY", "QUESTION_READY"].includes(room.status) && Array.isArray(room.roundChoices) && room.roundChoices.length > 0) {
        return room.roundChoices;
    }
    return resolveChoicesForQuestion(room, question);
}

function getBetSelection(bet) {
    if (Array.isArray(bet?.choices) && bet.choices.length > 0) {
        return bet.choices.map(Number);
    }
    if (Number.isInteger(bet?.choice)) {
        return [bet.choice];
    }
    return [];
}

function getAnswerSelection(room) {
    if (Array.isArray(room?.answer) && room.answer.length > 0) {
        return room.answer.map(Number);
    }
    if (Number.isInteger(room?.answer)) {
        return [room.answer];
    }
    return null;
}

function selectionKey(selection) {
    return Array.isArray(selection) ? selection.join("-") : "";
}

function formatSelectionText(selection, choices) {
    if (!Array.isArray(selection) || selection.length === 0) return "";
    if (selection.length === 1) {
        const idx = selection[0];
        return choices[idx] || `選択肢 ${idx + 1}`;
    }
    return selection
        .map((idx, rankIndex) => `${rankIndex + 1}位: ${choices[idx] || `選択肢 ${idx + 1}`}`)
        .join(" / ");
}

function normalizeSelection(rawSelection, rankCount, choiceCount) {
    let arr;
    if (rankCount === 1) {
        if (Array.isArray(rawSelection)) {
            if (rawSelection.length !== 1) throw new Error("選択肢を1つ選択してください");
            arr = [Number(rawSelection[0])];
        } else {
            arr = [Number(rawSelection)];
        }
    } else {
        if (!Array.isArray(rawSelection) || rawSelection.length !== rankCount) {
            throw new Error(`1位〜${rankCount}位まですべて選択してください`);
        }
        arr = rawSelection.map(Number);
    }

    for (const idx of arr) {
        if (!Number.isInteger(idx) || idx < 0 || idx >= choiceCount) {
            throw new Error("選択肢が不正です");
        }
    }
    if (new Set(arr).size !== rankCount) {
        throw new Error("同じ選択肢を複数の順位に重複して選択することはできません");
    }
    return arr;
}

function calculatePool(room) {
    return getRoundBetTotal(room) + (isFinalRound(room) ? room.carryover : 0);
}

function calculateOdds(room) {
    const question = getCurrentQuestion(room);
    if (getRankCount(question) > 1) return null;

    const choices = getCurrentChoices(room);
    const totals = Array(choices.length).fill(0);
    for (const bet of room.bets) {
        const selection = getBetSelection(bet);
        if (selection.length === 1 && selection[0] >= 0 && selection[0] < totals.length) {
            totals[selection[0]] += bet.amount;
        }
    }

    const pool = calculatePool(room);
    return totals.map(total =>
        total === 0 ? null : Number((pool / total).toFixed(2))
    );
}

function calculateCombinationOdds(room) {
    const question = getCurrentQuestion(room);
    const rankCount = getRankCount(question);
    if (rankCount <= 1) return null;

    const pool = calculatePool(room);
    const groups = new Map();

    for (const bet of room.bets) {
        const selection = getBetSelection(bet);
        if (selection.length !== rankCount) continue;
        const key = selectionKey(selection);
        const existing = groups.get(key);
        if (existing) {
            existing.totalAmount += bet.amount;
            existing.betCount += 1;
        } else {
            groups.set(key, {
                key,
                choices: selection,
                totalAmount: bet.amount,
                betCount: 1
            });
        }
    }

    return [...groups.values()]
        .map(item => ({
            ...item,
            odds: item.totalAmount === 0 ? null : Number((pool / item.totalAmount).toFixed(2))
        }))
        .sort((a, b) => b.totalAmount - a.totalAmount || b.betCount - a.betCount);
}

// オッズはルーム単位で最大1秒に1回だけ再計算する。
// state生成時に参加者・主催者向けで重複計算されることも防ぐ。
function getCachedOdds(room) {
    const now = Date.now();
    if (!room.oddsCache || now - room.oddsCache.calculatedAt >= 1000) {
        room.oddsCache = {
            calculatedAt: now,
            odds: calculateOdds(room),
            combinationOdds: calculateCombinationOdds(room)
        };
    }
    return room.oddsCache;
}

function createPublicRoomState(room) {
    const question = getCurrentQuestion(room);
    const rankCount = getRankCount(question);
    const choices = getCurrentChoices(room);
    const oddsSnapshot = getCachedOdds(room);
    const odds = oddsSnapshot.odds;
    const combinationOdds = oddsSnapshot.combinationOdds;
    const oddsVisible = question.oddsVisible !== false;
    return {
        code: room.code,
        participantDataName: room.participantDataName,
        config: {
            ...room.config,
            choices: choices.length
        },
        status: room.status,
        bettingDeadlineAt: room.bettingDeadlineAt || null,
        bettingCountdownStartsAt: room.bettingCountdownStartsAt || null,
        questionBetDurationSeconds: question.betDurationSeconds || 10,
        round: room.round,
        isFinalRound: isFinalRound(room),
        carryover: room.carryover,
        question: question.question,
        choiceSource: question.choiceSource || "custom",
        participantBetBonus: question.choiceSource === "participants"
            ? (Number(question.participantBetBonus) || 0)
            : 0,
        rankCount,
        questionChoices: choices,
        participants: Object.values(room.participants)
            .filter(participant => participant.joinedAt !== null)
            .map(participant => ({
                number: participant.number,
                name: participant.name,
                points: room.status === "ANNOUNCING" ? null : participant.points,
                joinedAt: participant.joinedAt
            })),
        // 参加者向け状態では、非公開設定のオッズ値自体を送信しない
        oddsVisible,
        odds: oddsVisible ? odds : null,
        combinationOdds: oddsVisible ? combinationOdds : null,
        answer: ["RESULT", "FINISHED"].includes(room.status) ? room.answer : null,
        lastResult: ["RESULT", "FINISHED", "ANNOUNCING"].includes(room.status)
            ? room.lastResult
            : null,
        announcement: room.announcement ? {
            topN: room.announcement.topN,
            autoUntilRank: room.announcement.autoUntilRank,
            revealed: room.announcement.revealed || [],
            pendingCount: (room.announcement.pending || []).length + (room.announcement.autoBatches || []).reduce((sum, batch) => sum + batch.length, 0),
            autoBatchesRemaining: (room.announcement.autoBatches || []).length,
            autoPaused: Boolean(room.announcement.autoPaused),
            currentBatchRemaining: room.announcement.autoBatches?.[0]?.length || 0,
            currentRevealedRange: formatAnnouncementRankRange(room.announcement.revealed),
            nextBatchRange: formatAnnouncementRankRange(room.announcement.autoBatches?.[0])
        } : null
    };
}

function createHostRoomState(room) {
    const state = createPublicRoomState(room);
    // 主催者には、参加者向けの表示設定にかかわらず常にオッズを送信する
    return {
        ...state,
        allParticipants: getAllParticipantsSorted(room).map(participant => ({
            number: participant.number,
            name: participant.name,
            points: participant.points,
            joinedAt: participant.joinedAt
        })),
        odds: getCachedOdds(room).odds,
        combinationOdds: getCachedOdds(room).combinationOdds,
        // 主催者向けには個別発表待ちの配列も含め、進捗表示・自動発表用の件数を付与する
        announcementSettings: structuredClone(announcementSettings),
        announcement: room.announcement ? {
            ...room.announcement,
            pendingCount: (room.announcement.pending || []).length +
                (room.announcement.autoBatches || []).reduce((sum, batch) => sum + batch.length, 0),
            autoBatchesRemaining: (room.announcement.autoBatches || []).length,
            autoPaused: Boolean(room.announcement.autoPaused),
            currentBatchRemaining: room.announcement.autoBatches?.[0]?.length || 0,
            currentRevealedRange: formatAnnouncementRankRange(room.announcement.revealed),
            nextBatchRange: formatAnnouncementRankRange(room.announcement.autoBatches?.[0])
        } : null
    };
}

function emitRoomState(room) {
    io.to(room.code).emit("state", createPublicRoomState(room));
    io.to(`${room.code}:host`).emit("hostState", createHostRoomState(room));
}

function isAllowedTransition(from, to) {
    const transitions = {
        LOBBY: ["QUESTION_READY"],
        QUESTION_READY: ["BETTING"],
        BETTING: ["BETTING_CLOSING"],
        BETTING_CLOSING: ["BETTING_CLOSED"],
        BETTING_CLOSED: ["ANSWER_SET"],
        ANSWER_SET: ["RESULT"],
        RESULT: ["QUESTION_READY", "FINAL_WAITING", "ANNOUNCING"],
        FINAL_WAITING: ["ANNOUNCING", "FINISHED"],
        ANNOUNCING: ["FINISHED"],
        FINISHED: []
    };
    return (transitions[from] || []).includes(to);
}

const app = express();
app.use(express.json({ limit: "50mb" }));
app.use(express.static(PUBLIC_DIR, {
    etag: false,
    lastModified: false,
    setHeaders(response) {
        response.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
        response.setHeader("Pragma", "no-cache");
        response.setHeader("Expires", "0");
    }
}));

// 参加者一覧ページ（ルームIDはURLクエリで指定）
app.get("/participants", (_request, response) => {
    response.sendFile(path.join(PUBLIC_DIR, "participants.html"));
});

app.get("/api/participant-data", (_request, response) => {
    response.json({ dataSets: dataSetSummaries() });
});

app.get("/api/host/:token/questions", (request, response) => {
    const room = roomByHost(String(request.params.token || ""));
    if (!room) return response.status(401).json({ error: "主催者認証に失敗しました" });
    response.json({ questions: room.questions, editable: !["FINAL_WAITING", "FINISHED"].includes(room.status), lockedThrough: room.status === "LOBBY" ? 0 : room.round });
});

// 管理パスワードで保護されたルーム一覧・削除API
app.get("/api/admin/rooms", requireRoomAdmin, (_request, response) => {
    const list = Object.values(rooms)
        .map(room => ({
            code: room.code,
            hostToken: room.hostToken,
            status: room.status,
            round: Number(room.round || 1),
            rounds: Number(room.config?.rounds || room.questions?.length || 0),
            participantCount: Object.values(room.participants || {}).filter(item => item.joinedAt !== null).length,
            participantDataName: room.participantDataName || "",
            createdAt: Number(room.createdAt) || null
        }))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    response.set("Cache-Control", "no-store");
    response.json({ rooms: list, count: list.length });
});

app.delete("/api/admin/rooms/:code", requireRoomAdmin, (request, response) => {
    const roomCode = normalizeRoomCode(request.params.code);
    if (!rooms[roomCode]) return response.status(404).json({ error: "指定したルームは存在しません。" });
    removeRoomAndUnusedDataSet(roomCode);
    saveAll();
    response.json({ ok: true, deleted: 1, roomCode });
});

app.delete("/api/admin/rooms", requireRoomAdmin, (_request, response) => {
    const roomCount = Object.keys(rooms).length;
    const dataSetCount = Object.keys(participantStore.dataSets || {}).length;
    resetAllRuntimeData();
    response.json({ ok: true, deleted: roomCount, deletedDataSets: dataSetCount, reset: true });
});

// ゲーム途中再開用バックアップ。ルーム状態・参加者データ・各問の途中経過JSONを保存する。
app.get("/api/admin/backup", requireRoomAdmin, (_request, response) => {
    const progressFiles = {};
    if (fs.existsSync(PROGRESS_DIR)) {
        for (const fileName of fs.readdirSync(PROGRESS_DIR)) {
            if (/^room_[A-Z0-9]+_round[0-9]+\.json$/.test(fileName)) {
                progressFiles[fileName] = fs.readFileSync(path.join(PROGRESS_DIR, fileName)).toString("base64");
            }
        }
    }
    const backup = {
        format: "bet-live-game-backup",
        version: 1,
        exportedAt: new Date().toISOString(),
        rooms,
        participantStore,
        progressFiles
    };
    response.set("Cache-Control", "no-store");
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.setHeader("Content-Disposition", `attachment; filename="bet-live-game-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json"`);
    response.send(JSON.stringify(backup));
});

function restoreFromRoundProgress(progress) {
    if (!progress || progress.format !== "bet-live-game-round-progress" || Number(progress.version) !== 1) {
        const err = new Error("途中経過バックアップ形式が正しくありません。");
        err.statusCode = 400;
        throw err;
    }
    const roomCode = normalizeRoomCode(progress.roomCode || progress.room?.code);
    if (!/^[A-Z0-9]{4,12}$/.test(roomCode)) {
        const err = new Error("ルームコードが不正です。");
        err.statusCode = 400;
        throw err;
    }
    const round = Math.floor(Number(progress.round));
    if (!Number.isSafeInteger(round) || round < 1 || round > 100) {
        const err = new Error("ラウンド番号が不正です。");
        err.statusCode = 400;
        throw err;
    }

    const timer = bettingCloseTimers.get(roomCode);
    if (timer) clearTimeout(timer);
    bettingCloseTimers.delete(roomCode);

    if (progress.room && typeof progress.room === "object" && !Array.isArray(progress.room)) {
        if (normalizeRoomCode(progress.room.code || roomCode) !== roomCode) {
            const err = new Error(`ルームデータが不正です（${roomCode}）。`);
            err.statusCode = 400;
            throw err;
        }
        const restoredRoom = structuredClone(progress.room);
        restoredRoom.code = roomCode;
        restoredRoom.hostToken ||= createId();
        if (!restoredRoom.status || restoredRoom.status === "ANSWER_SET") {
            restoredRoom.status = "RESULT";
        }
        restoredRoom.bettingDeadlineAt = null;
        restoredRoom.bettingCountdownStartsAt = null;
        restoredRoom.round = round;

        if (progress.dataSet && typeof progress.dataSet === "object" && !Array.isArray(progress.dataSet)) {
            const dsId = String(progress.dataSet.id || restoredRoom.participantDataId || createId(10));
            const restoredDataSet = structuredClone(progress.dataSet);
            restoredDataSet.id = dsId;
            restoredDataSet.members ||= {};
            participantStore.dataSets[dsId] = restoredDataSet;
            restoredRoom.participantDataId = dsId;
        } else if (!restoredRoom.participantDataId || !participantStore.dataSets[restoredRoom.participantDataId]) {
            const ds = createDataSet(restoredRoom.participantDataName || `復元データ (${roomCode})`, true);
            for (const p of Object.values(restoredRoom.participants || {})) {
                ds.members[String(p.number)] = {
                    number: Number(p.number),
                    name: cleanName(p.name) || `参加者${p.number}`,
                    createdAt: Date.now()
                };
            }
            restoredRoom.participantDataId = ds.id;
            restoredRoom.participantDataName = ds.name;
        }

        const maxParticipantNum = Math.max(
            0,
            ...Object.values(restoredRoom.participants || {}).map(p => Number(p.number) || 0),
            ...Object.values(participantStore.dataSets[restoredRoom.participantDataId]?.members || {}).map(m => Number(m.number) || 0)
        );
        participantStore.nextNumber = Math.max(
            Number(participantStore.nextNumber) || 1,
            Number(progress.nextNumber) || 1,
            maxParticipantNum + 1
        );
        rooms[roomCode] = restoredRoom;
    } else if (rooms[roomCode]) {
        // 旧形式の途中経過JSON：既存ルームの該当ラウンド結果時点へ巻き戻す
        const existing = rooms[roomCode];
        existing.round = Math.min(existing.questions.length, Math.max(1, round));
        existing.status = "RESULT";
        existing.carryover = Number(progress.carryover || 0);
        existing.lastResult = progress.result && typeof progress.result === "object"
            ? structuredClone(progress.result)
            : null;
        existing.answer = existing.lastResult?.answer ?? null;
        existing.bets = [];
        existing.usedKeys = {};
        existing.bettingDeadlineAt = null;
        existing.bettingCountdownStartsAt = null;
        existing.announcement = null;
        existing.announcementMode = null;
        existing.roundChoices = null;
        existing.roundChoiceParticipantNumbers = null;
        const dataSet = participantStore.dataSets[existing.participantDataId];
        for (const entry of Array.isArray(progress.ranking) ? progress.ranking : []) {
            const num = Number(entry.participantNumber);
            if (!Number.isSafeInteger(num) || num <= 0) continue;
            const clean = cleanName(entry.name) || `参加者${num}`;
            const points = Number(entry.points || 0);
            const target = existing.participants[String(num)];
            if (target) {
                target.points = points;
                target.joinedAt ||= Date.now();
            } else {
                existing.participants[String(num)] = {
                    number: num,
                    name: clean,
                    points,
                    joinedAt: Date.now()
                };
                if (dataSet && !dataSet.members[String(num)]) {
                    dataSet.members[String(num)] = { number: num, name: clean, createdAt: Date.now() };
                }
            }
            participantStore.nextNumber = Math.max(Number(participantStore.nextNumber) || 1, num + 1);
        }
    } else {
        // 旧形式の途中経過JSONかつサーバー上にルームが無い場合：ランキングと問題設定から再構築
        const questions = structuredClone(questionBank);
        while (questions.length < round) {
            questions.push({
                id: questions.length + 1,
                question: `問題 ${questions.length + 1}`,
                choices: ["選択肢1", "選択肢2"],
                choiceSource: "custom",
                participantNumbers: [],
                participantBetBonus: 0,
                rankCount: 1,
                betDurationSeconds: 10,
                oddsVisible: true
            });
        }
        if (typeof progress.question === "string" && progress.question.trim()) {
            questions[round - 1].question = progress.question.trim().slice(0, 300);
        }
        const dataSet = createDataSet(`復元データ (${roomCode})`, true);
        const participants = {};
        let maxNum = 0;
        for (const entry of Array.isArray(progress.ranking) ? progress.ranking : []) {
            const num = Number(entry.participantNumber);
            if (!Number.isSafeInteger(num) || num <= 0) continue;
            maxNum = Math.max(maxNum, num);
            const clean = cleanName(entry.name) || `参加者${num}`;
            dataSet.members[String(num)] = { number: num, name: clean, createdAt: Date.now() };
            participants[String(num)] = {
                number: num,
                name: clean,
                points: Number(entry.points || 0),
                joinedAt: Date.now()
            };
        }
        participantStore.nextNumber = Math.max(Number(participantStore.nextNumber) || 1, maxNum + 1);
        rooms[roomCode] = {
            code: roomCode,
            hostToken: createId(),
            participantDataId: dataSet.id,
            participantDataName: dataSet.name,
            config: {
                initialPoints: 100,
                rounds: questions.length,
                choices: questions[round - 1]?.choices?.length || 2,
                maxBet: 20
            },
            questions,
            roundChoices: null,
            roundChoiceParticipantNumbers: null,
            status: "RESULT",
            bettingDeadlineAt: null,
            bettingCountdownStartsAt: null,
            round,
            carryover: Number(progress.carryover || 0),
            participants,
            bets: [],
            answer: progress.result?.answer ?? null,
            lastResult: progress.result && typeof progress.result === "object"
                ? structuredClone(progress.result)
                : null,
            usedKeys: {},
            createdAt: Date.now()
        };
    }

    migrateData();
    saveAll();
    if (rooms[roomCode].status === "BETTING_CLOSING" && rooms[roomCode].bettingDeadlineAt) {
        scheduleBettingClose(rooms[roomCode]);
    }
    emitRoomState(rooms[roomCode]);

    return {
        ok: true,
        format: progress.format,
        restoredRooms: 1,
        restoredRoomCode: roomCode,
        hostToken: rooms[roomCode].hostToken,
        round: rooms[roomCode].round,
        restoredDataSets: Object.keys(participantStore.dataSets || {}).length,
        exportedAt: progress.savedAt || null
    };
}

// 自動保存された問題ごとの途中経過JSON一覧・復元API
app.get("/api/admin/progress", requireRoomAdmin, (_request, response) => {
    const items = [];
    if (fs.existsSync(PROGRESS_DIR)) {
        for (const fileName of fs.readdirSync(PROGRESS_DIR)) {
            if (!/^room_[A-Z0-9]+_round[0-9]+\.json$/.test(fileName)) continue;
            try {
                const parsed = JSON.parse(fs.readFileSync(path.join(PROGRESS_DIR, fileName), "utf8"));
                if (parsed?.format === "bet-live-game-round-progress") {
                    items.push({
                        fileName,
                        roomCode: normalizeRoomCode(parsed.roomCode || parsed.room?.code),
                        round: Number(parsed.round || 1),
                        savedAt: parsed.savedAt || null,
                        question: String(parsed.question || ""),
                        participantCount: Array.isArray(parsed.ranking) ? parsed.ranking.length : 0,
                        hasFullSnapshot: Boolean(parsed.room)
                    });
                }
            } catch {
                // 壊れたファイルは一覧から除外
            }
        }
    }
    items.sort((a, b) => String(b.savedAt || "").localeCompare(String(a.savedAt || "")) || b.round - a.round);
    response.set("Cache-Control", "no-store");
    response.json({ progressFiles: items });
});

app.post("/api/admin/progress/restore", requireRoomAdmin, (request, response) => {
    try {
        const fileName = String(request.body?.fileName || "");
        if (!/^room_[A-Z0-9]+_round[0-9]+\.json$/.test(fileName)) {
            return response.status(400).json({ error: "途中経過ファイル名が不正です。" });
        }
        const filePath = path.join(PROGRESS_DIR, fileName);
        if (!fs.existsSync(filePath)) {
            return response.status(404).json({ error: "指定された途中経過ファイルが見つかりません。" });
        }
        const progress = JSON.parse(fs.readFileSync(filePath, "utf8"));
        const result = restoreFromRoundProgress(progress);
        response.json(result);
    } catch (error) {
        const status = error.statusCode || 500;
        response.status(status).json({ error: error.message || "途中経過を復元できませんでした。" });
    }
});

// バックアップを読み込み、現在のランタイムデータを置き換えて再開する。
app.post("/api/admin/backup/restore", requireRoomAdmin, (request, response) => {
    try {
        const backup = request.body;
        if (backup?.format === "bet-live-game-round-progress") {
            const result = restoreFromRoundProgress(backup);
            return response.json(result);
        }
        if (!backup || backup.format !== "bet-live-game-backup" || backup.version !== 1 ||
            !backup.rooms || typeof backup.rooms !== "object" || Array.isArray(backup.rooms) ||
            !backup.participantStore || typeof backup.participantStore !== "object" ||
            !backup.participantStore.dataSets || typeof backup.participantStore.dataSets !== "object" || Array.isArray(backup.participantStore.dataSets)) {
            return response.status(400).json({ error: "バックアップ形式が正しくありません。" });
        }
        const roomEntries = Object.entries(backup.rooms);
        if (roomEntries.length > 500) return response.status(400).json({ error: "ルーム数が上限（500件）を超えています。" });
        for (const [code, room] of roomEntries) {
            if (!/^[A-Z0-9]{4,12}$/.test(code) || !room || typeof room !== "object" || normalizeRoomCode(room.code || code) !== code) {
                return response.status(400).json({ error: `ルームデータが不正です（${code}）。` });
            }
        }
        const progressFiles = backup.progressFiles && typeof backup.progressFiles === "object" && !Array.isArray(backup.progressFiles) ? backup.progressFiles : {};
        if (Object.keys(progressFiles).length > 2000) return response.status(400).json({ error: "途中経過JSONファイル数が上限を超えています。" });
        for (const [name, encoded] of Object.entries(progressFiles)) {
            if (!/^room_[A-Z0-9]+_round[0-9]+\.json$/.test(name) || typeof encoded !== "string" || encoded.length > 5_000_000 ||
                !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
                return response.status(400).json({ error: `バックアップ内の途中経過JSONが不正です（${name}）。` });
            }
            try { JSON.parse(Buffer.from(encoded, "base64").toString("utf8")); }
            catch { return response.status(400).json({ error: `途中経過JSONを読み込めません（${name}）。` }); }
        }

        for (const code of Object.keys(rooms)) removeRoom(code);
        for (const timer of bettingCloseTimers.values()) clearTimeout(timer);
        bettingCloseTimers.clear();
        rooms = structuredClone(backup.rooms);
        participantStore = structuredClone(backup.participantStore);
        migrateData();

        if (DATA_DIR === __dirname || DATA_DIR === path.parse(DATA_DIR).root) {
            throw new Error("DATA_DIR の指定が安全ではないため、復元を中止しました。");
        }
        fs.rmSync(PROGRESS_DIR, { recursive: true, force: true });
        fs.mkdirSync(PROGRESS_DIR, { recursive: true });
        for (const [name, encoded] of Object.entries(progressFiles)) {
            fs.writeFileSync(path.join(PROGRESS_DIR, name), Buffer.from(encoded, "base64"));
        }
        saveAll();
        for (const room of Object.values(rooms)) {
            if (room.status === "BETTING_CLOSING" && room.bettingDeadlineAt) scheduleBettingClose(room);
            emitRoomState(room);
        }
        response.json({ ok: true, restoredRooms: Object.keys(rooms).length, restoredDataSets: Object.keys(participantStore.dataSets || {}).length, exportedAt: backup.exportedAt || null });
    } catch (error) {
        console.error("[バックアップ復元] エラー:", error);
        const status = error.statusCode || 500;
        response.status(status).json({ error: `バックアップを復元できませんでした：${error.message}` });
    }
});

app.post("/api/rooms", async (request, response) => {
    try {
        // ローカルPCから送信された問題があればこのルームだけに適用し、未指定ならサーバーのquestions.jsonを使う。
        const selectedQuestions = request.body.questions === undefined
            ? structuredClone(questionBank)
            : normalizeQuestions(request.body.questions);
        const selectedDataId = String(request.body.participantDataId || "");
        const newDataName = cleanDataName(request.body.newParticipantDataName);
        let dataSet;

        if (selectedDataId) {
            dataSet = participantStore.dataSets[selectedDataId];
            if (!dataSet || dataSet.temporary) {
                return response.status(400).json({
                    error: "選択した参加者データがありません"
                });
            }
        } else if (newDataName) {
            dataSet = createDataSet(newDataName);
        } else {
            dataSet = createDataSet("空の参加者データ", true);
        }

        const rawInitialPoints = Number(request.body.initialPoints ?? 100);

        if (!Number.isSafeInteger(rawInitialPoints) || rawInitialPoints < 1) {
            return response.status(400).json({
                error: "初期ポイントは1以上の整数にしてください"
            });
        }

        let maxBet = 20;
        if (request.body.maxBet !== undefined) {
            if (request.body.maxBet === null || String(request.body.maxBet).trim() === "") {
                maxBet = null;
            } else {
                const rawMaxBet = Number(request.body.maxBet);
                if (!Number.isSafeInteger(rawMaxBet) || rawMaxBet < 1) {
                    return response.status(400).json({
                        error: "ベット上限は1以上の整数または未指定（空欄）にしてください"
                    });
                }
                maxBet = rawMaxBet;
            }
        }

        const requestedRoomCode = normalizeRoomCode(request.body.roomCode);
        let roomCode;
        if (requestedRoomCode) {
            if (!/^[A-Z0-9]{4,12}$/.test(requestedRoomCode)) {
                return response.status(400).json({
                    error: "指定ルームIDは英数字4～12文字で入力してください"
                });
            }
            if (rooms[requestedRoomCode]) {
                return response.status(409).json({
                    error: "指定したルームIDは既に使用されています"
                });
            }
            roomCode = requestedRoomCode;
        } else {
            roomCode = createUniqueRoomCode();
        }
        const room = {
            code: roomCode,
            createdAt: Date.now(),
            hostToken: createId(),
            participantDataId: dataSet.id,
            participantDataName: dataSet.name,
            config: {
                initialPoints: rawInitialPoints,
                rounds: selectedQuestions.length,
                choices: selectedQuestions[0].choices.length,
                maxBet
            },
            questions: selectedQuestions,
            roundChoices: null,
            roundChoiceParticipantNumbers: null,
            status: "LOBBY",
            bettingDeadlineAt: null,
            bettingCountdownStartsAt: null,
            round: 1,
            carryover: 0,
            participants: {},
            bets: [],
            answer: null,
            lastResult: null,
            announcement: null,
            usedKeys: {}
        };

        importDataSetMembers(room, dataSet);
        rooms[roomCode] = room;
        saveAll();

        const baseUrl = process.env.PUBLIC_BASE_URL ||
            `${request.protocol}://${request.get("host")}`;
        const participationUrl = `${baseUrl}/?room=${encodeURIComponent(roomCode)}`;

        response.json({
            roomCode,
            hostToken: room.hostToken,
            participantDataName: room.participantDataName,
            url: participationUrl,
            participantsUrl: `${baseUrl}/participants?room=${encodeURIComponent(roomCode)}`,
            qr: await QRCode.toDataURL(participationUrl)
        });
    } catch (error) {
        console.error("ルーム作成エラー:", error);
        response.status(500).json({ error: "ルームを作成できませんでした" });
    }
});

app.post("/api/rooms/:code/join", (request, response) => {
    const room = rooms[normalizeRoomCode(request.params.code)];
    if (!room) {
        return response.status(404).json({ error: "ルームがありません" });
    }

    const name = cleanName(request.body.name);
    const numberText = String(request.body.participantNumber || "").trim();

    if (!name) {
        return response.status(400).json({ error: "名前を入力してください" });
    }

    const dataSet = participantStore.dataSets[room.participantDataId];
    if (!dataSet) {
        return response.status(500).json({ error: "参加者データがありません" });
    }

    let participant;
    let assignedNumber;

    if (numberText === "") {
        const member = addMasterParticipant(dataSet, name);
        assignedNumber = member.number;
        participant = {
            number: member.number,
            name: member.name,
            points: room.config.initialPoints,
            joinedAt: Date.now()
        };
        room.participants[String(member.number)] = participant;
    } else {
        const participantNumber = Number(numberText);
        if (!Number.isSafeInteger(participantNumber) || participantNumber <= 0) {
            return response.status(400).json({ error: "参加者番号が不正です" });
        }

        const member = dataSet.members[String(participantNumber)];
        if (!member) {
            return response.status(404).json({
                error: "この参加者データに番号が登録されていません"
            });
        }
        if (member.name !== name) {
            return response.status(401).json({
                error: "参加者番号と名前が一致しません"
            });
        }

        assignedNumber = participantNumber;
        participant = participantByNumber(room, participantNumber);

        if (!participant) {
            participant = {
                number: member.number,
                name: member.name,
                points: room.config.initialPoints,
                joinedAt: Date.now()
            };
            room.participants[String(member.number)] = participant;
        } else {
            participant.joinedAt ||= Date.now();
        }
    }

    saveAll();
    emitRoomState(room);
    response.json({
        participantNumber: assignedNumber,
        state: createPublicRoomState(room)
    });
});

app.get("/api/rooms/:code/participants", (request, response) => {
    const room = rooms[normalizeRoomCode(request.params.code)];
    if (!room) return response.status(404).json({ error: "ルームがありません" });

    const participants = Object.values(room.participants || {})
        .filter(participant => participant.joinedAt !== null)
        .sort((a, b) => Number(a.number) - Number(b.number))
        .map(participant => ({ number: participant.number, name: participant.name }));

    response.set("Cache-Control", "no-store");
    response.json({ roomCode: room.code, count: participants.length, participants });
});

app.get("/api/rooms/:code", (request, response) => {
    const room = rooms[normalizeRoomCode(request.params.code)];
    if (!room) {
        return response.status(404).json({ error: "ルームがありません" });
    }
    response.json(createPublicRoomState(room));
});

app.get("/api/health", (_request, response) => {
    response.json({ ok: true });
});

const server = http.createServer(app);
const io = new Server(server, {
    maxHttpBufferSize: 3e6,
    connectionStateRecovery: {
        maxDisconnectionDuration: 120000,
        skipMiddlewares: false
    }
});

const bettingCloseTimers = new Map();

function clearBettingCloseTimer(roomCode) {
    const timer = bettingCloseTimers.get(roomCode);
    if (timer) clearTimeout(timer);
    bettingCloseTimers.delete(roomCode);
}

function finishBettingClose(room) {
    if (room.status !== "BETTING_CLOSING") return;
    clearBettingCloseTimer(room.code);
    room.status = "BETTING_CLOSED";
    room.bettingDeadlineAt = null;
    room.bettingCountdownStartsAt = null;
    saveAll();
    emitRoomState(room);
}

function scheduleBettingClose(room) {
    clearBettingCloseTimer(room.code);
    if (room.status !== "BETTING_CLOSING" || !room.bettingDeadlineAt) return;

    const remaining = room.bettingDeadlineAt - Date.now();
    if (remaining <= 0) {
        finishBettingClose(room);
        return;
    }

    const timer = setTimeout(() => finishBettingClose(room), remaining);
    bettingCloseTimers.set(room.code, timer);
}

// サーバー再起動時も、保存済みの締切時刻からカウントダウンを復元する
for (const room of Object.values(rooms)) {
    if (room.status === "BETTING_CLOSING" && room.bettingDeadlineAt) {
        scheduleBettingClose(room);
    }
}

io.on("connection", socket => {
    socket.on("subscribe", payload => {
        const roomCode = normalizeRoomCode(payload?.roomCode);
        const room = rooms[roomCode];

        if (!room) {
            socket.emit("roomError", { error: "ルームがありません" });
            return;
        }

        socket.join(room.code);
        if (payload?.hostToken) {
            const hostRoom = roomByHost(payload.hostToken);
            if (hostRoom && hostRoom.code === room.code) {
                socket.join(`${room.code}:host`);
                socket.emit("hostState", createHostRoomState(room));
                return;
            }
        }
        socket.emit("state", createPublicRoomState(room));
    });

    socket.on("bet", (data = {}, acknowledge = () => {}) => {
        try {
            const room = rooms[normalizeRoomCode(data.roomCode)];
            if (!room) throw new Error("ルームがありません");
            if (!(["BETTING", "BETTING_CLOSING"].includes(room.status))) {
                throw new Error("現在はベットできません");
            }
            if (room.status === "BETTING_CLOSING" && Date.now() >= Number(room.bettingDeadlineAt || 0)) {
                finishBettingClose(room);
                throw new Error("ベット受付を締め切りました");
            }

            const participantNumber = Number(data.participantNumber);
            const participant = participantByNumber(room, participantNumber);
            if (!participant || participant.joinedAt === null) {
                throw new Error("参加者認証に失敗しました");
            }

            const idempotencyKey = String(data.idempotencyKey || "");
            if (!idempotencyKey || idempotencyKey.length > 128) {
                throw new Error("送信キーが不正です");
            }
            if (room.usedKeys[idempotencyKey]) {
                acknowledge({ ok: true, duplicate: true });
                return;
            }

            const amount = Number(data.amount);
            if (!Number.isSafeInteger(amount) || amount <= 0) {
                throw new Error("ベット額が不正です");
            }
            const question = getCurrentQuestion(room);
            const rankCount = getRankCount(question);
            const currentChoices = getCurrentChoices(room);
            const rawSelection = data.choices !== undefined ? data.choices : data.choice;
            const selection = normalizeSelection(rawSelection, rankCount, currentChoices.length);

            const previousBets = room.bets.filter(
                bet => bet.participantNumber === participantNumber
            );
            const previousAmount = previousBets.reduce(
                (total, bet) => total + bet.amount, 0
            );
            const availablePoints = participant.points + previousAmount;

            if (availablePoints < amount) throw new Error("残高不足です");

            if (!isFinalRound(room) && room.config.maxBet && amount > room.config.maxBet) {
                throw new Error(`ベット上限は ${room.config.maxBet.toLocaleString()} pt です（最終問題のみ制限なし）`);
            }

            participant.points = availablePoints - amount;
            room.bets = room.bets.filter(
                bet => bet.participantNumber !== participantNumber
            );
            room.bets.push({
                id: createId(10),
                participantNumber,
                choice: rankCount === 1 ? selection[0] : null,
                choices: selection,
                amount,
                at: Date.now()
            });

            room.usedKeys[idempotencyKey] = Date.now();
            saveAll();
            emitRoomState(room);
            acknowledge({ ok: true, replaced: previousBets.length > 0 });
        } catch (error) {
            acknowledge({ ok: false, error: error.message || "ベットに失敗しました" });
        }
    });

    socket.on("host", (data = {}, acknowledge = () => {}) => {
        try {
            const room = roomByHost(data.hostToken);
            if (!room) throw new Error("主催者認証に失敗しました");

            if (data.action === "saveAnnouncementSettings") {
                announcementSettings = normalizeAnnouncementSettings({
                    topN: data.topN,
                    comments: { ...announcementSettings.comments, ...(data.comments || {}) }
                });
                writeJson(ANNOUNCEMENT_SETTINGS_FILE, announcementSettings);
                // 発表中に変更したコメントは、まだ個別発表していない人にも即時反映する。
                if (room.announcement) {
                    room.announcement.comments = { ...announcementSettings.comments };
                    saveAll();
                }
                emitRoomState(room);
                acknowledge({ ok: true, announcementSettings });
                return;
            }

            if (data.action === "saveQuestions") {
                if (["FINAL_WAITING", "FINISHED"].includes(room.status)) throw new Error("終了したゲームの問題は編集できません");
                const updatedQuestions = normalizeQuestions(data.questions);
                const currentIndex = room.round - 1;
                const currentEditable = room.status === "QUESTION_READY";
                const currentDurationEditable = ["QUESTION_READY", "BETTING"].includes(room.status);
                const priorLockedCount = room.status === "LOBBY" ? 0 : currentIndex;
                const minimumLength = room.status === "LOBBY" ? 1 : room.round;
                if (updatedQuestions.length < minimumLength) {
                    throw new Error("進行済み・進行中の問題は削除できません");
                }
                for (let index = 0; index < priorLockedCount; index++) {
                    if (JSON.stringify(updatedQuestions[index]) !== JSON.stringify(room.questions[index])) {
                        throw new Error(`問題${index + 1}は進行済みのため編集できません`);
                    }
                }
                if (currentDurationEditable) {
                    const before = room.questions[currentIndex];
                    const after = updatedQuestions[currentIndex];
                    if (!after) throw new Error("現在の問題は削除できません");
                    if (!currentEditable &&
                        (before.question !== after.question ||
                         before.choiceSource !== after.choiceSource ||
                         before.rankCount !== after.rankCount ||
                         Number(before.participantBetBonus || 0) !== Number(after.participantBetBonus || 0) ||
                         JSON.stringify(before.participantNumbers || []) !== JSON.stringify(after.participantNumbers || []) ||
                         JSON.stringify(before.choices) !== JSON.stringify(after.choices) ||
                         before.oddsVisible !== after.oddsVisible)) {
                        throw new Error("ベット受付開始後は、現在の問題文・選択肢・解答形式・ボーナス・オッズ表示設定を変更できません。制限時間のみ変更できます。");
                    }
                } else if (room.status !== "LOBBY" &&
                    JSON.stringify(updatedQuestions[currentIndex]) !== JSON.stringify(room.questions[currentIndex])) {
                    throw new Error(`問題${currentIndex + 1}は締切カウントダウン開始後のため編集できません`);
                }
                room.questions = updatedQuestions;
                room.config.rounds = room.questions.length;
                room.config.choices = getCurrentChoices(room).length;
                saveAll();
                emitRoomState(room);
                acknowledge({ ok: true });
                return;
            }

            if (data.action === "closeBetting") {
                if (room.status !== "BETTING") {
                    throw new Error("現在はベット締切操作を実行できません");
                }
                const seconds = Number(getCurrentQuestion(room).betDurationSeconds || 10);
                if (!Number.isInteger(seconds) || seconds < 1 || seconds > 600) {
                    throw new Error("問題編集で締切までの時間を1～600秒に設定してください");
                }
                const animationDurationMs = 3000;
                room.status = "BETTING_CLOSING";
                room.bettingCountdownStartsAt = Date.now() + animationDurationMs;
                room.bettingDeadlineAt = room.bettingCountdownStartsAt + seconds * 1000;
                saveAll();
                emitRoomState(room);
                scheduleBettingClose(room);
                acknowledge({ ok: true, durationSeconds: seconds, bettingCountdownStartsAt: room.bettingCountdownStartsAt, bettingDeadlineAt: room.bettingDeadlineAt });
                return;
            }

            if (data.action === "revealAutoBatch") {
                if (room.status !== "ANNOUNCING" || !room.announcement) {
                    throw new Error("アプリ内結果発表中ではありません");
                }
                if (room.announcement.autoPaused) throw new Error("次のグループを発表する操作をしてください");
                const batch = room.announcement.autoBatches?.[0];
                if (!batch?.length) throw new Error("自動発表する順位は残っていません");
                const person = batch.shift();
                room.announcement.revealed.push({ ...person, comment: "" });
                if (batch.length === 0) {
                    room.announcement.autoBatches.shift();
                    if (room.announcement.autoBatches.length > 0) room.announcement.autoPaused = true;
                }
                saveAll();
                emitRoomState(room);
                acknowledge({ ok: true, count: 1, paused: Boolean(room.announcement.autoPaused) });
                return;
            }

            if (data.action === "continueAutoAnnouncement") {
                if (room.status !== "ANNOUNCING" || !room.announcement) {
                    throw new Error("アプリ内結果発表中ではありません");
                }
                if (!room.announcement.autoPaused || !(room.announcement.autoBatches || []).length) {
                    throw new Error("次のグループを開始できる状態ではありません");
                }
                // 次の順位グループへ移る際、直前のグループの表示をクリアする。
                room.announcement.revealed = [];
                room.announcement.autoPaused = false;
                saveAll();
                emitRoomState(room);
                acknowledge({ ok: true });
                return;
            }

            if (data.action === "revealNext") {
                if (room.status !== "ANNOUNCING" || !room.announcement) {
                    throw new Error("アプリ内結果発表中ではありません");
                }
                const next = room.announcement.pending.shift();
                if (!next) throw new Error("個別発表する参加者は残っていません");
                const comment = room.announcement.comments?.[String(next.rank)] || "";
                room.announcement.revealed.push({ ...next, comment });
                saveAll();
                emitRoomState(room);
                acknowledge({ ok: true });
                return;
            }

            const actionMap = {
                start: "QUESTION_READY",
                startBetting: "BETTING",
                setAnswer: "ANSWER_SET",
                finalize: "RESULT",
                next: "QUESTION_READY",
                finish: "FINAL_WAITING",
                prepareAnnouncement: "FINAL_WAITING",
                startAnnouncement: "ANNOUNCING",
                publishFinalResults: "FINISHED"
            };
            const nextStatus = actionMap[data.action];

            if (data.action === "finish" && !isFinalRound(room)) {
                throw new Error("最終問題の結果確定後に実行してください");
            }
            if (!nextStatus || !isAllowedTransition(room.status, nextStatus)) {
                throw new Error(`不正な状態遷移: ${room.status} -> ${nextStatus || data.action}`);
            }

            if (data.action === "prepareAnnouncement") {
                if (room.status !== "RESULT" || !isFinalRound(room)) throw new Error("最終問題の結果確定後に実行してください");
                room.announcementMode = "in_app";
            }

            if (data.action === "startAnnouncement") {
                if (room.status !== "FINAL_WAITING" || (room.announcementMode && room.announcementMode !== "in_app")) {
                    throw new Error("最終結果発表画面に進んでからランキング発表を開始してください");
                }
                if (!isFinalRound(room)) throw new Error("最終問題の結果確定後に実行してください");
                // 旧データなどで発表方式が未設定でも、主催者が開始を押した場合はアプリ内方式として確定する。
                room.announcementMode = "in_app";
                const sorted = Object.values(room.participants)
                    .filter(p => p.joinedAt !== null)
                    .sort((a, b) => Number(b.points || 0) - Number(a.points || 0));
                announcementSettings = normalizeAnnouncementSettings({
                    topN: data.topN || announcementSettings.topN || 10,
                    comments: { ...announcementSettings.comments, ...(data.comments || {}) }
                });
                writeJson(ANNOUNCEMENT_SETTINGS_FILE, announcementSettings);
                const topN = Math.max(1, Math.min(sorted.length, announcementSettings.topN));
                const autoUntilRank = Math.max(topN, Math.min(sorted.length, Number(data.autoUntilRank) || 10));
                let previousPoints = null;
                let rank = 0;
                const ranked = sorted.map((p, index) => {
                    const points = Number(p.points || 0);
                    if (points !== previousPoints) rank = index + 1;
                    previousPoints = points;
                    return { participantNumber: p.number, name: p.name, points, rank };
                });

                // 1〜10位は個別発表。11位以下は11〜20, 21〜30, ..., 91〜100の10人単位で区切って自動発表する。
                // 各グループ内は順位番号の大きい人から順に発表する。
                const autoBatches = buildLowerAnnouncementBatches(ranked, topN);
                const comments = Object.fromEntries(
                    Object.entries(announcementSettings.comments)
                        .filter(([key]) => Number(key) >= 1 && Number(key) <= topN)
                );
                room.announcement = {
                    topN,
                    autoUntilRank,
                    comments,
                    revealed: [],
                    autoBatches,
                    autoPaused: false,
                    pending: ranked.filter(person => person.rank <= topN).slice().reverse()
                };
            }

            if (data.action === "startBetting") {
                const question = getCurrentQuestion(room);
                const selectedParticipants = question.choiceSource === "participants"
                    ? getSelectedParticipantsForQuestion(room, question)
                    : [];
                const resolvedChoices = question.choiceSource === "participants"
                    ? selectedParticipants.map(formatParticipantChoice)
                    : [...(question.choices || [])];
                const minChoices = Math.max(2, getRankCount(question));
                if (resolvedChoices.length < minChoices) {
                    throw new Error(
                        question.choiceSource === "participants"
                            ? `選択肢に選んだ参加者が不足しているためベットを開始できません（問題編集で最低 ${minChoices} 名選択してください）`
                            : `選択肢が不足しているためベットを開始できません（最低 ${minChoices} 個必要です）`
                    );
                }
                room.roundChoices = resolvedChoices;
                room.roundChoiceParticipantNumbers = question.choiceSource === "participants"
                    ? selectedParticipants.map(p => Number(p.number))
                    : null;
                room.config.choices = resolvedChoices.length;
            }

            if (data.action === "setAnswer") {
                const question = getCurrentQuestion(room);
                const rankCount = getRankCount(question);
                const choices = getCurrentChoices(room);
                const selection = normalizeSelection(data.answer, rankCount, choices.length);
                room.answer = rankCount === 1 ? selection[0] : selection;
            }

            if (data.action === "finalize") settle(room);

            if (data.action === "next") {
                if (room.round >= room.config.rounds) throw new Error("最終ラウンドです");
                clearBettingCloseTimer(room.code);
                room.bettingDeadlineAt = null;
                room.round += 1;
                room.roundChoices = null;
                room.roundChoiceParticipantNumbers = null;
                room.bets = [];
                room.answer = null;
                room.lastResult = null;
                room.usedKeys = {};
                room.config.choices = getCurrentChoices(room).length;
            }

            if (data.action === "start") {
                room.roundChoices = null;
                room.roundChoiceParticipantNumbers = null;
                room.config.choices = getCurrentChoices(room).length;
            }

            if (["start", "startBetting", "next"].includes(data.action)) {
                room.bettingDeadlineAt = null;
                room.bettingCountdownStartsAt = null;
            }
            if (data.action === "finish") room.announcementMode = "external";
            room.status = nextStatus;
            saveAll();
            emitRoomState(room);
            acknowledge({ ok: true });
        } catch (error) {
            acknowledge({ ok: false, error: error.message || "操作に失敗しました" });
        }
    });
});

function calculateParticipantBetBonuses(room) {
    const question = getCurrentQuestion(room);
    const bonusPerBettor = question?.choiceSource === "participants"
        ? Math.max(0, Math.floor(Number(question.participantBetBonus) || 0))
        : 0;
    const bonusByParticipant = new Map();
    const bettorCountByParticipant = new Map();
    const participantBonuses = [];

    if (bonusPerBettor <= 0) {
        return { bonusPerBettor: 0, bonusByParticipant, bettorCountByParticipant, participantBonuses };
    }

    const choiceParticipantNumbers = getChoiceParticipantNumbers(room);
    const bettorSetsByIndex = choiceParticipantNumbers.map(() => new Set());

    for (const bet of room.bets) {
        const selection = getBetSelection(bet);
        for (const choiceIndex of selection) {
            if (Number.isInteger(choiceIndex) && choiceIndex >= 0 && choiceIndex < bettorSetsByIndex.length) {
                bettorSetsByIndex[choiceIndex].add(Number(bet.participantNumber));
            }
        }
    }

    choiceParticipantNumbers.forEach((participantNumber, index) => {
        const bettorCount = bettorSetsByIndex[index].size;
        const bonusPoints = bettorCount * bonusPerBettor;
        const participant = participantByNumber(room, participantNumber);
        if (bonusPoints > 0) {
            bonusByParticipant.set(participantNumber, bonusPoints);
        }
        if (bettorCount > 0) {
            bettorCountByParticipant.set(participantNumber, bettorCount);
        }
        participantBonuses.push({
            participantNumber,
            name: participant?.name || "",
            bettorCount,
            bonusPerBettor,
            bonusPoints
        });
    });

    return { bonusPerBettor, bonusByParticipant, bettorCountByParticipant, participantBonuses };
}

function createParticipantChanges(
    room,
    payoutByParticipant = new Map(),
    bonusByParticipant = new Map(),
    bettorCountByParticipant = new Map()
) {
    const betTotals = new Map();
    for (const bet of room.bets) {
        betTotals.set(
            bet.participantNumber,
            (betTotals.get(bet.participantNumber) || 0) + bet.amount
        );
    }

    const answerKey = selectionKey(getAnswerSelection(room));

    return Object.values(room.participants)
        .filter(participant => participant.joinedAt !== null)
        .map(participant => {
            const betAmount = betTotals.get(participant.number) || 0;
            const payout = payoutByParticipant.get(participant.number) || 0;
            const bonusPoints = bonusByParticipant.get(participant.number) || 0;
            const bonusBettorCount = bettorCountByParticipant.get(participant.number) || 0;
            return {
                participantNumber: participant.number,
                betAmount,
                payout,
                bonusPoints,
                bonusBettorCount,
                change: payout + bonusPoints - betAmount,
                beforePoints: participant.points - payout - bonusPoints + betAmount,
                afterPoints: participant.points,
                points: participant.points,
                isCorrect: Boolean(answerKey) && room.bets.some(
                    bet => bet.participantNumber === participant.number &&
                        selectionKey(getBetSelection(bet)) === answerKey
                )
            };
        });
}

function saveRoundProgressJson(room) {
    try {
        const participants = Object.values(room.participants || {})
            .filter(p => p.joinedAt !== null)
            .sort((a, b) => Number(b.points || 0) - Number(a.points || 0));
        let previousPoints = null;
        let currentRank = 0;
        const ranking = participants.map((participant, index) => {
            const points = Number(participant.points || 0);
            if (points !== previousPoints) currentRank = index + 1;
            previousPoints = points;
            return {
                rank: currentRank,
                participantNumber: participant.number,
                name: participant.name,
                points
            };
        });
        const roomSnapshot = structuredClone(room);
        roomSnapshot.status = "RESULT";
        roomSnapshot.bettingDeadlineAt = null;
        roomSnapshot.bettingCountdownStartsAt = null;
        const dataSet = room.participantDataId && participantStore.dataSets?.[room.participantDataId]
            ? structuredClone(participantStore.dataSets[room.participantDataId])
            : null;
        const progress = {
            format: "bet-live-game-round-progress",
            version: 1,
            roomCode: room.code,
            round: Number(room.round),
            savedAt: new Date().toISOString(),
            question: room.questions?.[room.round - 1]?.question || "",
            answer: room.lastResult?.answerChoice || "",
            result: structuredClone(room.lastResult || {}),
            carryover: Number(room.carryover || 0),
            ranking,
            room: roomSnapshot,
            dataSet,
            nextNumber: Number(participantStore.nextNumber || 1)
        };
        const fileName = `room_${room.code}_round${room.round}.json`;
        writeJson(path.join(PROGRESS_DIR, fileName), progress);
        console.log(`途中経過JSON保存完了: ${fileName}`);
    } catch (err) {
        console.error("途中経過JSON保存エラー:", err.message);
    }
}

function settle(room) {
    const roundBetTotal = getRoundBetTotal(room);
    const choices = getCurrentChoices(room);
    const answerSelection = getAnswerSelection(room);
    const answerKey = selectionKey(answerSelection);
    const answerChoice = formatSelectionText(answerSelection, choices);
    const winningBets = answerKey
        ? room.bets.filter(bet => selectionKey(getBetSelection(bet)) === answerKey)
        : [];

    // 参加者選択肢の被ベットボーナスは、勝敗やキャリーオーバーに関係なく別途付与する
    const {
        bonusPerBettor,
        bonusByParticipant,
        bettorCountByParticipant,
        participantBonuses
    } = calculateParticipantBetBonuses(room);
    for (const [participantNumber, bonusPoints] of bonusByParticipant) {
        const participant = participantByNumber(room, participantNumber);
        if (participant) participant.points += bonusPoints;
    }

    if (winningBets.length === 0) {
        room.carryover += roundBetTotal;
        room.lastResult = {
            answer: room.answer,
            answerChoice,
            winnerCount: 0,
            pool: 0,
            payouts: [],
            carriedOver: roundBetTotal,
            carryover: room.carryover,
            participantBetBonus: bonusPerBettor,
            participantBonuses,
            participantChanges: createParticipantChanges(
                room,
                new Map(),
                bonusByParticipant,
                bettorCountByParticipant
            )
        };
        saveRoundProgressJson(room);
        return;
    }

    const appliedCarryover = isFinalRound(room) ? room.carryover : 0;
    const totalPayoutPool = roundBetTotal + appliedCarryover;
    const totalWinningAmount = winningBets.reduce((total, bet) => total + bet.amount, 0);
    const payoutByParticipant = new Map();
    let paidAmount = 0;

    winningBets.forEach((bet, index) => {
        const payout = index === winningBets.length - 1
            ? totalPayoutPool - paidAmount
            : Math.floor(totalPayoutPool * bet.amount / totalWinningAmount);
        paidAmount += payout;
        payoutByParticipant.set(
            bet.participantNumber,
            (payoutByParticipant.get(bet.participantNumber) || 0) + payout
        );
    });

    const payouts = [];
    for (const [participantNumber, amount] of payoutByParticipant) {
        const participant = participantByNumber(room, participantNumber);
        if (participant) participant.points += amount;
        payouts.push({ participantNumber, amount });
    }

    if (appliedCarryover > 0) room.carryover = 0;

    room.lastResult = {
        answer: room.answer,
        answerChoice,
        winnerCount: payoutByParticipant.size,
        pool: totalPayoutPool,
        appliedCarryover,
        payouts,
        carryover: room.carryover,
        participantBetBonus: bonusPerBettor,
        participantBonuses,
        participantChanges: createParticipantChanges(
            room,
            payoutByParticipant,
            bonusByParticipant,
            bettorCountByParticipant
        )
    };
    saveRoundProgressJson(room);
}

function buildLowerAnnouncementBatches(ranked, topN) {
    const lower = (Array.isArray(ranked) ? ranked : [])
        .filter(person => Number(person.rank) > topN)
        .slice()
        .sort((a, b) => Number(b.rank) - Number(a.rank));

    const buckets = new Map();
    for (const person of lower) {
        const rank = Math.max(1, Number(person.rank) || 1);
        const bucketIndex = Math.floor((rank - 1) / 20);
        if (!buckets.has(bucketIndex)) buckets.set(bucketIndex, []);
        buckets.get(bucketIndex).push(person);
    }

    return [...buckets.entries()]
        .sort((a, b) => b[0] - a[0])
        .map(([, items]) => items);
}

function formatAnnouncementRankRange(items) {
    if (!Array.isArray(items) || items.length === 0) return "";
    const ranks = items.map(item => Number(item.rank)).filter(Number.isFinite);
    if (ranks.length === 0) return "";
    const minRank = Math.min(...ranks);
    const maxRank = Math.max(...ranks);
    return minRank === maxRank ? `${minRank}位` : `${minRank}〜${maxRank}位`;
}

const isMainModule = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMainModule) {
    server.listen(PORT, "0.0.0.0", () => {
        console.log(`BET LIVE http://localhost:${PORT}`);
    });
}

export {
    app,
    server,
    io,
    normalizeQuestions,
    resolveChoicesForQuestion,
    getCurrentChoices,
    getRankCount,
    getBetSelection,
    getAnswerSelection,
    selectionKey,
    formatSelectionText,
    normalizeSelection,
    calculateOdds,
    calculateCombinationOdds,
    calculateParticipantBetBonuses,
    buildLowerAnnouncementBatches,
    formatAnnouncementRankRange,
    saveRoundProgressJson,
    restoreFromRoundProgress,
    settle,
    createPublicRoomState,
    createHostRoomState
};
