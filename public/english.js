"use strict";

// Translate the static template once, before any project or session content is inserted.
if (en) {
	const labels = {
		"열린 세션": "Open sessions", "새 탭에서 열기": "Open in new tab",
		"모델 룰": "Model rules", "조회 대상": "Scope", "새로고침": "Refresh",
		"메뉴": "Menu", "주 메뉴": "Main navigation", "대시보드": "Dashboard",
		"원격 컴퓨터": "Remote computers", "제어 봇": "Control bot", "릴레이": "Relay", "업데이트": "Updates",
		"연결 중": "Connecting", "작업 알림": "Task notifications", "테마": "Theme", "로그아웃": "Sign out",
		"세션": "Sessions", "세션 재개": "Resume", "새 세션": "New session", "계정별 사용량": "Account usage",
		"세션 필터": "Session filters", "세션 검색": "Search sessions", "세션, 폴더, 모델, 계정 검색": "Search sessions, folders, models, or accounts",
		"표시 방식": "Layout", "카드 보기": "Grid view", "목록 보기": "List view", "세션을 불러오는 중…": "Loading sessions…",
		"조건에 맞는 세션이 없습니다.": "No matching sessions.", "필터 초기화": "Clear filters", "실행 중인 세션이 없습니다.": "No active sessions.",
		"닫기": "Close", "취소": "Cancel", "만들기": "Create", "저장": "Save", "바꾸기": "Apply", "복사": "Copy", "불러오는 중…": "Loading…",
		"세션 제목": "Session title", "새 세션 만들기": "New session", "실행할 컴퓨터": "Run on",
		"작업 디렉터리": "Working directory", "찾아보기": "Browse", "절대경로. 없는 디렉터리면 확인 후 새로 만듭니다.": "Enter an absolute path. We’ll ask before creating a missing directory.",
		"상위 폴더": "Parent folder", "이 폴더 안에서 찾기": "Search this folder", "이 폴더 선택": "Choose folder",
		"모델": "Model", "생각 수준": "Reasoning", "초기 프롬프트": "Initial prompt", "(선택)": "(optional)",
		"모델별 기본값": "Per-model defaults", "기본값 불러오기": "Load defaults", "기본값 해제": "Clear defaults",
		"서브에이전트 자동 병렬화": "Auto-parallel subagents", "omp 기본값": "omp default", "끔": "Off", "제안만": "Suggest only", "자동 판단": "Automatic",
		"이 서버와 연결된 컴퓨터에서 해당 모델을 선택할 때 적용합니다. 실행 중인 세션은 모델 변경 창에서 기본값을 불러오세요.": "Applies when selecting this model on this server or a connected computer. For an existing session, load defaults in the model picker.",
		"세션을 시작할 때 보낼 첫 요청": "What should the agent do first?", "모델 바꾸기": "Change model",
		"대화는 유지됩니다. 변경한 모델과 생각 수준은 다음 요청부터 적용됩니다.": "Your conversation stays intact. The new model and reasoning level apply to your next request.",
		"세션 설정": "Session settings", "플랜 모드": "Plan mode", "작업 전에 계획을 세우고 승인을 기다립니다.": "Ask for approval before implementing a plan.",
		"빠른 모드": "Fast mode", "지원 모델에서 우선 처리합니다. 사용량이 늘어날 수 있습니다.": "Use priority processing on supported models. This may increase usage.",
		"도구 실행 승인": "Tool approvals", "모두 자동 실행": "Allow all tools", "명령 실행 전 승인": "Ask before running commands",
		"파일 수정·명령 실행 전 승인": "Ask before editing files or running commands",
		"카드에 ‘입력 필요’가 표시되면 세션에 접속해 승인하세요.": "When a card says “Input needed”, join the session to review the request.",
		"자동 압축": "Auto-compact", "대화가 길어지면 요약해서 이어갑니다.": "Summarize long conversations to keep working.",
		"업데이트 후 자동 재시작": "Restart after updates", "세션이 쉬고 있을 때 새 버전을 적용합니다.": "Apply the new version when the session is idle.",
		"세션 알림": "Session notifications", "이 세션의 푸시·텔레그램 알림을 받습니다.": "Get push and Telegram notifications for this session.",
		"지금까지의 대화를 요약해 컨텍스트를 줄입니다": "Summarize the conversation to free up context", "지금 압축": "Compact now",
		"제목·디렉터리 검색": "Search by title or directory",
		"릴레이 설정": "Relay settings", "리버스 프록시를 쓰면": "Behind a reverse proxy, set only the ", "외부 주소": "Public URL",
		"만 저장하세요. 서버에서 직접 HTTPS를 제공하려면 도메인과 Cloudflare 정보를 입력한 뒤 인증서를 발급하세요.": ". To serve HTTPS directly, enter your domain and Cloudflare credentials, then issue a certificate.",
		"(리버스 프록시 사용 시)": "(reverse proxy)", "입력하면 접속 링크를 이 주소로 만듭니다. 비워 두면 아래 직접 발급한 인증서의 주소를 씁니다.": "Session links use this address. Leave it blank to use the certificate domain below.",
		"도메인": "Domain", "(직접 발급 시)": "(direct HTTPS)", "HTTPS 포트": "HTTPS port", "Cloudflare API 토큰": "Cloudflare API token",
		'Cloudflare → My Profile → API Tokens → "Edit zone DNS" 템플릿으로 만든 토큰. 비워 두면 저장된 토큰을 유지합니다.': "In Cloudflare, go to My Profile → API Tokens and use the Edit zone DNS template. Leave blank to keep the saved token.",
		"이메일": "Email", "Let's Encrypt 계정 연락처": "Let's Encrypt contact email", "A 레코드 IP": "A record IP",
		"발급할 때 도메인의 A 레코드를 위 IP로 설정": "Set the domain’s A record to this IP when issuing the certificate", "저장 후 인증서 발급": "Save and issue certificate",
		"설정": "Settings", "텔레그램 봇 토큰": "Telegram bot token", "텔레그램에서 @BotFather에게 /newbot 을 보내 봇을 만들면 '숫자:문자' 형식의 토큰을 줍니다.": "Send /newbot to @BotFather in Telegram to create a bot and get its token.",
		"봇 모델": "Bot model", "대시보드 조작에는 빠르고 저렴한 모델로도 충분합니다. 바꾸면 다음 메시지부터 적용됩니다.": "A small, fast model is usually enough. Changes apply to the next message.",
		"봇에게 시킬 일 (예: 쇼핑 세션 지금 뭐 해?)": "Ask the bot about your sessions…", "멈춤": "Stop", "보내기": "Send",
		"연결된 Mac에서 세션을 시작하거나 화면 제어 작업을 요청할 수 있습니다.": "Start sessions on a connected Mac or delegate tasks that need its screen.",
		"새 Mac 연결 방법과 설치 명령": "Connect a new Mac", "Mac에서": "On your Mac, open ", "터미널": "Terminal",
		"을 열고 아래 명령을 붙여 넣어 실행합니다. (bun · omp · tmux가 없으면 함께 설치)": " and run the command below. It also installs Bun, omp, and tmux if needed.",
		"잠시 뒤 위 목록에 Mac이 나타나면": "When the Mac appears above, click ", "권한 요청": "Request permissions",
		"을 누르고, Mac의 시스템 설정 > 개인정보 보호 및 보안에서": ". In System Settings → Privacy & Security, open ",
		"화면 및 시스템 오디오 녹음": "Screen & System Audio Recording", "과": " and ", "손쉬운 사용": "Accessibility", "에": ", and enable ", "을 켭니다.": " in both.",
		"omp를 처음 쓰는 Mac이면 터미널에서": "If this Mac is new to omp, run ", "를 한 번 실행해 모델 로그인을 합니다.": " in Terminal to sign in to your model provider.",
		"+ 새 세션": "+ New session", "에서 실행할 컴퓨터로 Mac을 고르면 됩니다.": " lets you select the Mac as your target computer.",
		"설치 명령 복사": "Copy install command",
		"Mac의 omp는 이 서버와 같은 버전으로 자동으로 맞춰지고(서버가 업데이트되면 따라감), 예전 버전으로 돌던 세션은 쉬고 있을 때 대화를 이어서 다시 시작됩니다. 연결 프로그램도 서버에서 바뀌면 스스로 새 버전으로 바뀝니다.": "The Mac agent updates itself and matches the server’s omp version. Older sessions resume their conversations once idle.",
		"명령에 연결 토큰이 들어 있습니다(대시보드 로그인 토큰과는 별개). 유출되었다면 토큰을 재발급하고 각 Mac에서 명령을 다시 실행하세요. 연결 프로그램은 Mac이 잠자기에 들어가지 않게 막고(화면은 평소처럼 꺼짐), 작업이 오면 화면을 깨웁니다. 화면이 잠겨 있으면 위 목록에": "The command contains a connection token, not your dashboard login token. If exposed, rotate it and run the new command on each Mac. The agent prevents sleep and wakes the display when needed. If you see ",
		"화면 잠김": "Screen locked", "이 뜨고, Mac에서 화면 공유가 켜져 있으면": ", enable Screen Sharing on the Mac and choose ", "잠금 해제": "Unlock",
		"로 Mac 암호를 넣어 풀 수 있습니다(암호는 저장하지 않음). 뚜껑을 닫은 MacBook은 외부 모니터 없이는 잠듭니다.": " to enter your Mac password. It is not saved. A closed MacBook sleeps without an external display.",
		"토큰 재발급": "Rotate token", "화면 잠금 해제": "Unlock screen",
		"Mac의 화면 공유로 접속해 잠금 화면에 Mac 로그인 암호를 입력합니다. macOS는 화면 공유 연결이 끊기면 바로 다시 잠그므로, 정한 시간 동안 연결을 열어 둔 채로 잠금 해제를 유지합니다(그동안 화면도 꺼지지 않음). 암호는 이번 한 번만 Mac에 전달하고 어디에도 저장하지 않습니다.": "Screen Sharing enters your password on the Mac’s lock screen. The connection stays open and the display stays awake for the selected time. macOS locks the screen again when the connection closes. Your password is sent once and never saved.",
		"Mac 로그인 암호": "Mac login password", "잠금 해제 유지": "Keep unlocked for", "30분": "30 minutes", "1시간": "1 hour", "3시간": "3 hours", "8시간": "8 hours",
		"알림": "Notifications", "모두 지우기": "Clear all", "확인 중…": "Checking…", "테스트": "Test", "알림 켜기": "Turn on notifications",
		"omp를 최신 버전으로 업데이트하고, 브라우저 세션 화면도 같은 버전으로 다시 빌드합니다. 실행 중인 세션은 작업이 끝나고 쉬고 있을 때 새 버전으로 다시 시작해 대화를 이어 갑니다.": "Update omp and rebuild its browser client to match. Sessions can resume their conversations on the new version when idle.",
		"이전 버전으로 실행 중인 세션": "Sessions on older versions", "쉬는 동안 자동 적용": "Restart when idle", "변경 내역": "Release notes", "다시 확인": "Check again",
		"플랜 승인": "Review plan", "실행 모델": "Implementation model", "수정 요청 내용 (수정 요청을 누를 때만 사용)": "What should change? Only sent when you request changes.",
		"← 목록": "← Back", "파일": "Files", "경로 복사 (세션에 붙여 넣어 참조)": "Copy the path to paste into a session", "경로 복사": "Copy path", "다운로드": "Download",
		"업로드 (세션 폴더의 uploads/에 저장, 끌어다 놓아도 됨)": "Upload or drop files into uploads/", "업로드": "Upload", "파일 검색": "Search files",
		"전체": "All", "최근 변경": "Recent", "문서": "Documents", "미디어": "Media",
		"자율 목표": "Autonomous goals", "자율 실행": "Autonomous run",
		"목표 연장": "Extend goal", "추가 토큰": "Additional tokens", "추가 시간 (분)": "Additional minutes",
		"추가 비용 한도 (USD)": "Additional cost limit (USD)", "남은 작업 또는 추가 지시 (선택)": "Remaining work or instructions (optional)",
		"연장 예약": "Queue extension",
		"같은 세션에서 기존 목표와 완료 기준을 이어갑니다. 입력한 예산은 이번 연장에만 적용되며, 남은 예산은 이월되지 않습니다.": "Continue the same objective and acceptance criteria in this session. This budget applies only to this extension. Unused budget does not carry over.",
		"켜면 대기열의 목표를 하나씩 순서대로 실행합니다. 끄면 실행 중인 목표는 일시정지됩니다.": "When on, queued goals run one at a time in order. Turning it off pauses the running goal.",
		"명령 실행 승인 요청": "Command approval request",
		"자율 실행 중인 목표가 승인을 기다리고 있습니다. 승인은 이 요청 한 번에만 적용됩니다.": "An autonomous goal is waiting for your approval. Approving applies to this request only.",
		"거부": "Deny", "이번만 승인": "Approve once", "대기열": "Queue", "새 목표 추가": "Add a goal",
		"목표": "Objective", "이 세션이 스스로 끝까지 해낼 일": "What should this session accomplish on its own?",
		"완료 기준": "Done when", "끝났다고 판단할 조건 (예: 테스트 통과, 빌드 성공)": "How to tell it's finished (e.g. tests pass, build succeeds)",
		"토큰 예산": "Token budget", "시간 제한 (분)": "Time limit (minutes)", "1 ~ 1,440분": "1–1,440 minutes", "1,000 ~ 10,000,000": "1,000–10,000,000",
		"비용 한도 (USD)": "Cost limit (USD)", "0이면 비용 한도 없음": "0 means no cost limit",
		"실패 시 재시도": "Retries on failure", "재시도 안 함": "No retries", "1회": "1 time", "2회": "2 times", "3회": "3 times",
		"시작 시각": "Start time", "비워 두면 차례가 오는 대로 시작": "Leave empty to start as soon as it's next in line",
		"반복": "Repeat", "반복 안 함": "No repeat", "매시간": "Hourly", "매일": "Daily", "매주": "Weekly",
		"추가만으로는 실행되지 않습니다. 위의 ‘자율 실행’을 켜야 시작됩니다.": "Adding a goal doesn't start it. Turn on Autonomous run above to begin.",
		"대기열에 추가": "Add to queue", "기록": "History", "알아둘 점": "Good to know",
		"목표는 세션의 omp 네이티브 Goal 모드로 실행되므로 세션이 켜져 있어야 진행됩니다.": "Goals run in the session's native omp Goal mode, so the session must be running for them to progress.",
		"예산은 턴이 끝날 때 확인하므로 한 턴이 토큰·시간 한도를 넘을 수 있습니다.": "Budgets are checked between turns, so a single turn can go over the token or time limit.",
		"비용은 메인 어시스턴트 사용량으로 계산한 추정치입니다. 서브에이전트 등은 빠질 수 있습니다.": "Cost is an estimate from the main assistant's usage. Subagents and similar work may not be included.",
		"자율 목표도 세션의 ‘도구 실행 승인’ 설정을 따릅니다. ‘모두 자동 실행’이어도 도구별 승인·거부 규칙은 유지됩니다.": "Goals use the session’s Tool approvals setting. Even with Allow all tools, explicit per-tool prompts and denials still apply.",
		"승인 요청, 진행 상황, 결과 보고는 기존 알림(푸시·텔레그램)으로 받습니다.": "Approval requests, progress and results arrive through your existing push and Telegram notifications.",
		"이 기능이 생기기 전에 시작된 세션은 다시 시작해야 목표를 실행합니다. 그동안 대기열은 보존됩니다.": "Sessions started before this feature must restart to run goals. The queue is kept until then.",
	};
	document.title = "Sessions · omp deck";
	const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
	while (walker.nextNode()) {
		const node = walker.currentNode;
		const key = node.data.trim();
		if (Object.hasOwn(labels, key)) node.data = node.data.replace(key, labels[key]);
	}
	for (const node of document.querySelectorAll("[aria-label], [placeholder], [title]")) {
		for (const attr of ["aria-label", "placeholder", "title"]) {
			const key = node.getAttribute(attr);
			if (key && Object.hasOwn(labels, key)) node.setAttribute(attr, labels[key]);
		}
	}
}

// Limit translation to server-generated fields. Never translate project names, chat, files or plans.
function localizeResponse(path, data) {
	if (path === "/api/usage") {
		for (const provider of data.providers) {
			for (const limit of provider.limits) {
				limit.label = limit.label.replace(/(\d+)시간$/, "$1h").replace(/(\d+)일$/, "$1d");
			}
		}
	} else if (path === "/api/accounts") {
		for (const block of Object.values(data.blocked ?? {})) block.reason = englishError(block.reason);
	} else if (path === "/api/notifications") {
		data.items.forEach(englishNotification);
	} else if (path === "/api/nodes") {
		for (const node of data.nodes) {
			if (node.hostsError) node.hostsError = englishError(node.hostsError);
			if (node.update?.error) node.update.error = englishError(node.update.error);
		}
	} else if (path.startsWith("/api/update") || path.startsWith("/api/relay")) {
		if (data.clientVersion) data.clientVersion = data.clientVersion.replace(" (패치 전)", " (unpatched)");
		if (data.httpsError) data.httpsError = englishError(data.httpsError);
		if (data.checkError) data.checkError = englishError(data.checkError);
		if (data.job?.error) data.job.error = englishError(data.job.error);
		if (data.job?.log) data.job.log = data.job.log.map(englishLog);
		if (data.log) data.log = data.log.map(englishLog);
	}
}

const serverMessages = {
	"모델 룰을 읽을 수 없습니다. omp 설정과 작업 폴더를 확인하세요.": "Cannot read model rules. Check the omp settings and working directory.",
	"원격 모델 룰을 읽을 수 없습니다. Mac 연결 프로그램과 omp 설정을 확인하세요.": "Cannot read remote model rules. Check the Mac agent and omp settings.",
	"인증이 필요합니다": "Sign in to continue.",
	"찾을 수 없습니다": "Not found.",
	"호스트를 찾을 수 없습니다": "Session host not found.",
	"세션을 찾을 수 없습니다": "Session not found.",
	"세션이 응답하지 않습니다. 잠시 뒤 다시 시도하세요": "The session is not responding. Try again shortly.",
	"바꿀 항목을 고르세요": "Choose a setting to change.",
	"바꾸지 못했습니다": "Could not apply changes.",
	"계정을 바꾸지 못했습니다": "Could not switch accounts.",
	"이 모델에서 지원하지 않는 설정입니다.": "This model does not support these settings.",
	"병렬 설정을 적용하려면 세션을 다시 시작하세요.": "Restart the session to apply parallel settings.",
	"이 omp 버전에서는 병렬 설정을 바꿀 수 없습니다.": "This version of omp cannot change parallel settings.",
	"승인 방식이 올바르지 않습니다": "Invalid approval mode.",
	"대시보드에 연결할 수 없습니다": "Could not connect to the dashboard.",
	"조직 설정이 OAuth 로그인을 허용하지 않음": "Your organization does not allow OAuth sign-in",
	"인증 실패 (다시 로그인 필요)": "Authentication failed. Sign in again",
	"로그인 갱신 실패 (다시 로그인 필요)": "Could not refresh credentials. Sign in again",
	"계정 정책으로 거절됨": "Blocked by account policy",
	"사용 한도 도달": "Usage limit reached",
	"제목을 입력하세요": "Enter a title.",
	"이미 실행 중인 세션입니다": "This session is already running.",
	"같은 디렉터리에서 실행 중인 omp가 이 세션을 쓰고 있을 수 있습니다": "Another omp process in this directory may be using this session.",
	"이 세션은 대시보드 연결 기능이 생기기 전에 시작되어 모델을 바꿀 수 없습니다. 세션을 다시 시작하면 됩니다": "Restart this older session before changing models.",
	"이 세션에서는 대시보드에서 플랜 모드를 바꿀 수 없습니다 (세션을 다시 시작하면 될 수 있습니다)": "Plan mode is unavailable for this session. Try restarting it.",
	"이 세션은 지금 압축 기능이 생기기 전에 시작되었습니다. 세션을 다시 시작하면 쓸 수 있습니다": "Restart this older session to enable compaction.",
	"작업 중에는 압축할 수 없습니다. 쉬고 있을 때 다시 시도하세요": "Wait until the session is idle before compacting.",
	"작업 중인 세션은 제목을 바꿀 수 없습니다. 쉬고 있을 때 다시 시도하세요": "Wait until the session is idle before renaming it.",
	"작업 중인 세션은 재시작할 수 없습니다. 쉬고 있을 때 다시 시도하세요": "Wait until the session is idle before restarting it.",
	"적용하려면 세션을 다시 시작해야 하는데, 지금 작업 중입니다. 쉬고 있을 때 다시 시도하세요": "This change requires a restart. Try again when the session is idle.",
	"세션 입력창을 찾을 수 없습니다 (다른 화면이 열려 있을 수 있습니다)": "Session input is unavailable. Another dialog may be open.",
	"터미널 입력창에 작성 중인 내용이 있어 제목을 바꿀 수 없습니다": "Finish the draft in the terminal before renaming this session.",
	"이미 재시작하는 중입니다": "Restart in progress.",
	"tmux 밖에서 실행 중이라 다시 시작할 수 없습니다": "Only tmux sessions can be restarted.",
	"tmux 밖에서 실행 중이라 재시작할 수 없습니다": "Only tmux sessions can be restarted.",
	"tmux 밖에서 실행 중이라 제목을 바꿀 수 없습니다": "Only tmux sessions can be renamed.",
	"tmux 창이 사라졌습니다": "The tmux window has closed.",
	"omp가 20초 안에 종료되지 않았습니다": "omp did not exit within 20 seconds.",
	"승인 대기 중인 플랜이 없습니다": "No plan is awaiting approval.",
	"이미 처리된 플랜입니다": "This plan has already been reviewed.",
	"선택할 수 없는 항목입니다": "This option is unavailable.",
	"선택할 수 없는 모델입니다": "This model is unavailable.",
	"수정 요청 내용을 입력하세요": "Describe the changes you want.",
	"메시지를 입력하세요": "Enter a message.",
	"알림을 보내지 못했습니다. 알림을 다시 켜 보세요": "Could not send a notification. Try enabling notifications again.",
	"도메인 형식이 올바르지 않습니다": "Enter a valid domain.",
	"이메일 형식이 올바르지 않습니다": "Enter a valid email address.",
	"A 레코드 IP 형식이 올바르지 않습니다": "Enter a valid IPv4 address for the A record.",
	"이미 인증서를 발급하는 중입니다": "Certificate issuance is already in progress.",
	"도메인과 Cloudflare API 토큰을 먼저 저장하세요": "Save the domain and Cloudflare API token first.",
	"원격 컴퓨터가 연결되어 있지 않습니다": "The remote computer is offline.",
	"암호를 입력하세요": "Enter your password.",
	"암호가 올바르지 않습니다": "Invalid password.",
	"화면 공유 연결이 끊겼습니다": "Screen Sharing disconnected.",
	"화면 공유가 꺼져 있습니다 (시스템 설정 > 일반 > 공유 > 화면 공유)": "Turn on Screen Sharing in System Settings → General → Sharing.",
	"화면 공유가 응답하지 않습니다": "Screen Sharing is not responding.",
	"Mac에서만 화면 잠금을 풀 수 있습니다": "Only Macs support screen unlocking.",
	"5900 포트에서 화면 공유가 아닌 서비스가 응답했습니다": "The service on port 5900 is not Screen Sharing.",
	"이 컴퓨터에서는 권한 요청을 지원하지 않습니다": "Permission requests are not supported on this computer.",
	"외부 주소는 https://도메인[:포트] 형식이어야 합니다 (경로 없이)": "Use an HTTPS URL without a path, such as https://example.com:8443.",
	"암호를 입력했지만 화면이 아직 잠겨 있습니다. Mac 화면을 확인하세요": "The screen is still locked. Check the Mac display.",
	"링크를 만들 수 없습니다": "Could not create a link.",
	"cwd는 절대경로여야 합니다": "Enter an absolute directory path.",
	"작업 디렉터리는 절대경로여야 합니다": "Enter an absolute directory path.",
	"prompt는 4000자 이하여야 합니다": "Limit the prompt to 4,000 characters.",
	"디렉터리를 읽을 수 없습니다": "Could not read the directory.",
	"파일 위치가 올바르지 않습니다": "Invalid file location.",
	"파일 경로가 올바르지 않습니다": "Invalid file path.",
	"파일을 찾을 수 없습니다": "File not found.",
	"파일 이름이 올바르지 않습니다": "Invalid filename.",
	"파일 크기가 올바르지 않습니다": "Invalid file size.",
	"허용되지 않은 경로입니다": "Access to this path is not allowed.",
	"파일이 너무 큽니다 (최대 2GB)": "File too large. The limit is 2 GB.",
	"업로드가 끝났거나 취소되었습니다. 다시 올리세요": "Upload expired or was cancelled. Upload the file again.",
	"업로드 순서가 맞지 않습니다": "Upload chunks arrived out of order.",
	"보낸 내용이 파일 크기와 맞지 않습니다": "Upload size mismatch.",
	"원격 컴퓨터가 경로를 알려 주지 않았습니다": "The remote computer did not return a path.",
	"서버의 omp 버전을 알 수 없습니다": "Could not determine the server’s omp version.",
	"최신 버전을 확인하지 못했습니다": "Could not check the latest version.",
	"이미 업데이트 중입니다": "Update already in progress.",
	"이미 업데이트하는 중입니다": "Update already in progress.",
	"git이 설치되어 있지 않아 세션 화면을 다시 빌드할 수 없습니다": "Install Git to rebuild the session client.",
	"업데이트 후 omp 버전을 확인할 수 없습니다": "Could not determine the omp version after the update.",
	"의존성 설치 중…": "Installing dependencies…",
	"세션 화면 빌드 중…": "Building the session client…",
	"실행 중인 세션은 쉬고 있을 때 새 버전으로 다시 시작됩니다 (자동 적용이 켜져 있으면)": "If automatic restarts are enabled, sessions will restart when idle.",
	"완료": "Done",
};

const errorPrefixes = {
	"서버 오류": "Server error", "재시작 실패": "Restart failed", "다시 시작하지 못했습니다": "Restart failed",
	"쓸 수 있는 모델이 아닙니다": "Model unavailable", "로그인된 계정이 아닙니다": "Account not signed in",
	"작업 디렉터리가 없습니다": "Working directory not found", "세션의 작업 디렉터리가 없습니다": "Session directory not found",
	"작업 디렉터리를 만들 수 없습니다": "Could not create the working directory", "작업 디렉터리를 확인할 수 없습니다": "Could not check the working directory",
	"디렉터리가 아닌 파일이 이미 있습니다": "A file already exists at this path", "tmux 실행 실패": "Could not start tmux",
	"폴더가 없습니다": "Folder not found", "읽을 권한이 없습니다": "Permission denied", "폴더를 읽을 수 없습니다": "Could not read folder",
	"파일을 저장하지 못했습니다": "Could not save file", "실패": "Failed", "현재 omp 버전": "Current omp version",
	"세션 화면 소스 받는 중": "Fetching browser client", "A 레코드 설정": "Setting A record", "화면 공유가 연결을 거부했습니다": "Screen Sharing refused the connection",
};

function englishError(message) {
	if (Object.hasOwn(serverMessages, message)) return serverMessages[message];
	const colon = message.indexOf(": ");
	const prefix = message.slice(0, colon);
	if (colon > 0 && Object.hasOwn(errorPrefixes, prefix)) return errorPrefixes[prefix] + message.slice(colon);
	return message
		.replace(/^요청 실패 \(HTTP (\d+)\)$/, "Request failed (HTTP $1)")
		.replace(/^제목은 한 줄, (\d+)자 이하여야 합니다$/, "Enter a single line of up to $1 characters.")
		.replace(/^(.+)이\(가\) 응답하지 않습니다$/, "$1 is not responding.")
		.replace(/^(.+)은\(는\) (.+) 계정에서 쓸 수 없는 모델입니다 .+$/, "The provider could not find $1 for $2. Choose a different account or model.")
		.replace(/^(.+) 계정은 지금 쓸 수 없습니다: (.+)\. omp가 (.+)까지 이 계정을 건너뛰고 다른 계정으로 보냅니다$/, (_, account, reason, until) => `${account} is unavailable: ${englishError(reason)}. omp will use another account until ${until} (KST).`)
		.replace(/^HTTPS 포트는 1~65535 사이이며 (\d+)와 달라야 합니다$/, "Use an HTTPS port from 1 to 65535 other than $1.")
		.replace(/^HTTPS 포트 (\d+)를 열 수 없습니다: /, "Could not bind HTTPS port $1: ")
		.replace(/^화면 공유가 Mac 계정 로그인을 받지 않습니다 \(인증 방식 (.+)\)$/, "Screen Sharing does not accept Mac logins (authentication methods: $1).")
		.replace(/^변경 내역을 가져오지 못했습니다 \(HTTP (\d+)\)$/, "Could not load release notes (HTTP $1).")
		.replace(/^Mac 계정 (.+)의 로그인 암호가 맞지 않습니다 .+$/, "Check the password for $1 and confirm that Screen Sharing allows this account.")
		.replace(/^.*백그라운드 작업 (\d+)개가 아직 진행 중.*$/, "Background tasks still running: $1. Try again when they finish.");
}

function englishLog(line) {
	return line.replace(/^(\[[^\]]+\] )?(.+)$/, (_, time, text) => (time ?? "") + englishError(text)
		.replace(/^세션 화면을 (v\S+)으로 교체했습니다$/, "Installed session client $1")
		.replace(/^세션 화면은 이미 (v\S+)입니다$/, "Session client already at $1")
		.replace(/^omp는 이미 최신입니다 \((.+)\)$/, "omp is up to date ($1)"));
}
