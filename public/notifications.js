"use strict";

// Notification history and Web Push use the same wire format. Preserve the session name verbatim.
function englishNotification(item) {
	if (item.tag === "test") {
		item.title = "omp deck test notification";
		item.body = "Notifications are working.";
		return;
	}
	if (item.kind === "input") {
		item.title = item.title?.replace(/^입력 필요 · /, "Input needed · ");
		if (item.body === "세션이 답을 기다리고 있습니다.") item.body = "This session is waiting for your reply.";
	} else if (item.kind === "plan") {
		item.title = item.title?.replace(/^플랜 승인 필요 · /, "Plan review needed · ");
		if (item.body === "대시보드에서 플랜을 확인하고 승인하거나 수정을 요청하세요.") {
			item.body = "Review the plan in the dashboard to approve it or request changes.";
		}
	} else if (item.kind === "done") {
		item.title = item.title?.replace(/^작업 완료 · /, "Task complete · ");
		const match = /^([\d시간분초 ]+) 동안 (서브에이전트까지 모두 마치고|작업하고) 쉬는 중입니다\.$/.exec(item.body);
		if (match) {
			const elapsed = match[1].replace("시간", "h").replace("분", "m").replace("초", "s");
			item.body = match[2] === "작업하고" ? `Finished in ${elapsed}.` : `All work, including subagents, finished in ${elapsed}.`;
		}
	}
}
