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
const CSV_DIR = path.join(DATA_DIR, "csv");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(CSV_DIR, { recursive: true });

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
    const topN = Math.max(1, Math.min(100, Math.floor(Number(value.topN) || 3)));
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

function createPublicRoomState(room) {
    const question = getCurrentQuestion(room);
    const rankCount = getRankCount(question);
    const choices = getCurrentChoices(room);
    const odds = calculateOdds(room);
    const combinationOdds = calculateCombinationOdds(room);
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
            autoBatchesRemaining: (room.announcement.autoBatches || []).length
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
        odds: calculateOdds(room),
        combinationOdds: calculateCombinationOdds(room),
        // 主催者向けには個別発表待ちの配列も含め、進捗表示・自動発表用の件数を付与する
        announcementSettings: structuredClone(announcementSettings),
        announcement: room.announcement ? {
            ...room.announcement,
            pendingCount: (room.announcement.pending || []).length +
                (room.announcement.autoBatches || []).reduce((sum, batch) => sum + batch.length, 0),
            autoBatchesRemaining: (room.announcement.autoBatches || []).length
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
        FINAL_WAITING: ["FINISHED"],
        ANNOUNCING: ["FINISHED"],
        FINISHED: []
    };
    return (transitions[from] || []).includes(to);
}

const app = express();
app.use(express.json({ limit: "50kb" }));
app.use(express.static(PUBLIC_DIR));

app.get("/api/participant-data", (_request, response) => {
    response.json({ dataSets: dataSetSummaries() });
});

app.get("/api/host/:token/questions", (request, response) => {
    const room = roomByHost(String(request.params.token || ""));
    if (!room) return response.status(401).json({ error: "主催者認証に失敗しました" });
    response.json({ questions: room.questions, editable: !["FINAL_WAITING", "FINISHED"].includes(room.status), lockedThrough: room.status === "LOBBY" ? 0 : room.round });
});

app.get("/api/host/:token/csv/round/:round", (request, response) => {
    const room = roomByHost(String(request.params.token || ""));
    if (!room) return response.status(401).json({ error: "主催者認証に失敗しました" });

    const round = Number(request.params.round) || room.round;
    const csvContent = generateRoundCsv(room, round);

    const fileName = encodeURIComponent(`room_${room.code}_round_${round}_ranking.csv`);
    response.setHeader("Content-Type", "text/csv; charset=utf-8");
    response.setHeader("Content-Disposition", `attachment; filename="${fileName}"; filename*=UTF-8''${fileName}`);
    response.send(csvContent);
});

app.post("/api/rooms", async (request, response) => {
    try {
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

        const roomCode = createUniqueRoomCode();
        const room = {
            code: roomCode,
            hostToken: createId(),
            participantDataId: dataSet.id,
            participantDataName: dataSet.name,
            config: {
                initialPoints: rawInitialPoints,
                rounds: questionBank.length,
                choices: questionBank[0].choices.length,
                maxBet
            },
            questions: structuredClone(questionBank),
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
                const batch = room.announcement.autoBatches.shift();
                if (!batch) throw new Error("自動発表する順位は残っていません");
                room.announcement.revealed.push(...batch.map(person => ({ ...person, comment: "" })));
                saveAll();
                emitRoomState(room);
                acknowledge({ ok: true, count: batch.length });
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

            if (data.action === "startAnnouncement") {
                if (!isFinalRound(room)) throw new Error("最終問題の結果確定後に実行してください");
                const sorted = Object.values(room.participants)
                    .filter(p => p.joinedAt !== null)
                    .sort((a, b) => Number(b.points || 0) - Number(a.points || 0));
                announcementSettings = normalizeAnnouncementSettings({
                    topN: data.topN || announcementSettings.topN,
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

                // 下位は順位帯ごと（10位刻み）にまとめ、上位topNは個別発表する
                const lower = ranked.filter(person => person.rank > topN);
                const autoGroups = new Map();
                for (const person of lower) {
                    // 指定順位までの最後の区間も、10順位以内のグループに分割する
                    const groupKey = person.rank <= autoUntilRank
                        ? `final-${Math.floor((autoUntilRank - person.rank) / 10)}`
                        : `band-${Math.floor((person.rank - 1) / 10)}`;
                    if (!autoGroups.has(groupKey)) autoGroups.set(groupKey, []);
                    autoGroups.get(groupKey).push(person);
                }
                const autoBatches = [...autoGroups.entries()]
                    .sort((a, b) => {
                        const maxA = Math.max(...a[1].map(person => person.rank));
                        const maxB = Math.max(...b[1].map(person => person.rank));
                        return maxB - maxA;
                    })
                    .map(([, people]) => people.slice().sort((a, b) => b.rank - a.rank));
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

function generateRoundCsv(room, roundNumber = room.round) {
    const sorted = Object.values(room.participants)
        .filter(p => p.joinedAt !== null)
        .sort((a, b) => Number(b.points || 0) - Number(a.points || 0));

    const rows = [
        ["順位", "参加者番号", "参加者名", "保有ポイント", "問題番号"]
    ];

    let previousPoints = null;
    let currentRank = 0;

    sorted.forEach((p, index) => {
        const points = Number(p.points || 0);
        if (points !== previousPoints) {
            currentRank = index + 1;
        }
        previousPoints = points;

        const escapeCsv = (val) => `"${String(val ?? "").replace(/"/g, '""')}"`;
        rows.push([
            currentRank,
            p.number,
            escapeCsv(p.name),
            points,
            roundNumber
        ]);
    });

    return "\uFEFF" + rows.map(r => r.join(",")).join("\r\n");
}

function saveRoundCsvFile(room) {
    try {
        const csvContent = generateRoundCsv(room, room.round);
        const fileName = `${room.code}_round${room.round}.csv`;
        const filePath = path.join(CSV_DIR, fileName);
        fs.writeFileSync(filePath, csvContent, "utf8");
        console.log(`CSV保存完了: ${filePath}`);
    } catch (err) {
        console.error("CSV保存エラー:", err.message);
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
        saveRoundCsvFile(room);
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
    saveRoundCsvFile(room);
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
    settle,
    createPublicRoomState,
    createHostRoomState
};
