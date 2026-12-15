"use strict";

const savedLanguage = localStorage.getItem("deck.language");
const en = savedLanguage ? savedLanguage === "en" : !/^ko\b/i.test(navigator.language);
const locale = en ? "en-US" : "ko-KR";
const t = (korean, english) => en ? english : korean;

function setLanguage(english) {
	const lang = english ? "en" : "ko";
	document.documentElement.lang = lang;
	const button = document.getElementById("language");
	button.lang = english ? "ko" : "en";
	button.textContent = english ? "한국어" : "EN";
	button.title = english ? "한국어로 전환" : "Switch to English";
	button.setAttribute("aria-label", button.title);
	button.onclick = () => {
		localStorage.setItem("deck.language", button.lang);
		// Never resubmit a failed login or discard a partially entered token.
		if (location.pathname === "/login") setLanguage(!english);
		else location.reload();
	};
	if (location.pathname === "/login") {
		document.title = english ? "Sign in · omp deck" : "로그인 · omp deck";
		document.querySelector('label[for="token"]').textContent = english ? "Sign in to your dashboard" : "대시보드 로그인";
		document.querySelector("form p").textContent = english ? "Enter the login token set on your server." : "서버에 설정한 로그인 토큰을 입력하세요.";
		document.getElementById("token").placeholder = english ? "Login token" : "로그인 토큰";
		document.querySelector('button[type="submit"]').textContent = english ? "Sign in" : "로그인";
		const error = document.getElementById("error");
		if (error) error.textContent = english ? "Invalid login token." : "토큰이 올바르지 않습니다";
	}
	// Service workers cannot read localStorage. Only share the two-letter language code.
	if ("caches" in window && "serviceWorker" in navigator) {
		caches.open("omp-deck-preferences").then(cache => cache.put("/language", new Response(lang)))
			.catch(err => console.warn("Could not save push language", err));
	}
}
setLanguage(en);
