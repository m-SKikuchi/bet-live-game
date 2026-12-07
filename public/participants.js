(() => {
  "use strict";

  const $ = id => document.getElementById(id);
  const roomCode = (new URLSearchParams(location.search).get("room") || "").trim().toUpperCase();
  let refreshTimer = null;
  let participants = [];

  function renderList() {
    const keyword = ($("participantSearch")?.value || "").trim().toLocaleLowerCase("ja");
    const filtered = participants.filter(participant =>
      String(participant.name || "").toLocaleLowerCase("ja").includes(keyword)
    );
    const list = $("participantList");
    list.replaceChildren();

    for (const participant of filtered) {
      const item = document.createElement("li");
      const number = document.createElement("span");
      number.className = "public-participant-number";
      number.textContent = `No.${participant.number}`;
      const name = document.createElement("strong");
      name.className = "public-participant-name";
      name.textContent = participant.name;
      item.append(number, name);
      list.append(item);
    }

    $("listMessage").textContent = keyword
      ? `${filtered.length}人表示（全${participants.length}人）`
      : (participants.length ? "参加者一覧" : "まだ参加者はいません。");
  }

  function showError(message) {
    $("listConnection").textContent = "取得できません";
    $("listMessage").textContent = message;
    $("participantList").replaceChildren();
    $("participantCount").textContent = "—";
  }

  async function refresh() {
    try {
      const response = await fetch(`/api/rooms/${encodeURIComponent(roomCode)}/participants`, { cache: "no-store" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "参加者一覧を取得できませんでした。");

      participants = Array.isArray(data.participants) ? data.participants : [];
      $("listConnection").textContent = "自動更新中";
      $("listRoomCode").textContent = `ルームID：${data.roomCode}`;
      $("participantCount").textContent = `${data.count}人`;
      $("lastUpdated").textContent = `最終更新：${new Date().toLocaleTimeString("ja-JP")}`;
      renderList();
    } catch (error) {
      showError(error.message || "通信に失敗しました。");
    }
  }

  $("participantSearch")?.addEventListener("input", renderList);
  if (!roomCode) {
    showError("URLにルームIDが指定されていません。主催者から参加者一覧URLを取得してください。");
    return;
  }

  refresh();
  refreshTimer = window.setInterval(refresh, 5000);
  window.addEventListener("beforeunload", () => window.clearInterval(refreshTimer));
})();
