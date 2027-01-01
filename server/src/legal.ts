// 17.17：Google の OAuth の公開に要る、myrec の公開ページ（ホームページとプライバシーポリシー）。ログインなしで読める。
// Google の「API サービスのユーザーデータに関するポリシー」の Limited Use の宣言を含める。

const STYLE = `body{font-family:-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif;background:#fbfcfb;color:#141716;margin:0;line-height:1.8}
main{max-width:760px;margin:0 auto;padding:40px 20px 64px}h1{font-size:26px;margin:0 0 8px}h2{font-size:18px;margin:32px 0 8px}
p,li{font-size:15px}a{color:#0b6b4f}.muted{color:#5b625f;font-size:13px}nav{display:flex;gap:16px;margin-bottom:24px;font-size:14px}
@media (prefers-color-scheme: dark){body{background:#0b0c0c;color:#eef1ef}a{color:#6fd3a8}.muted{color:#9aa39f}}`;

function page(title: string, body: string): Response {
  const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>${STYLE}</style></head>
<body><main><nav><a href="/about">myrec について</a><a href="/privacy">プライバシーポリシー</a><a href="/">myrec を開く</a></nav>${body}</main></body></html>`;
  return new Response(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=600" } });
}

export function aboutPage(host = ""): Response {
  return page(
    "myrec について",
    `<h1>myrec</h1>
<p>myrec は、オンライン会議の文字起こし・議事メモ・要約を作る会議記録アプリです。Mac アプリ、ブラウザ版、iPhone アプリで使えます。</p>
<h2>できること</h2>
<ul>
<li>会議の音声を文字にし、話した内容を字幕として残す</li>
<li>Mac アプリで、会議中の発言を日本語と英語の字幕で別のウィンドウに表示する</li>
<li>iPhone アプリで、向かい合って話す発言を日本語と英語に訳して画面に表示する</li>
<li>AI（Claude）による要約・議事メモ・論点の整理、会議についての質問</li>
<li>録音ボットを会議に呼び、録音・文字起こしする</li>
<li>カレンダー：Google カレンダーとつなぎ、予定の表示・作成・変更、参加者の招待、Google Meet の追加、出欠の返事を myrec から行う。予定を会議の記録や議題と結び付ける</li>
</ul>
<h2>Google カレンダーとの連携について</h2>
<p>利用者が自分で「Google アカウントをつなぐ」を選んだときだけ、Google のカレンダーにアクセスします。読み書きするのは、利用者が myrec のカレンダーの画面で見る・作る・直す・消す予定と、その参加者・出欠・会議の URL です。詳しくは<a href="/privacy">プライバシーポリシー</a>をご覧ください。</p>
<p class="muted">myrec は、この Web サイト（${(host || "この Worker").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!)}）で提供しています。</p>`,
  );
}

export function privacyPage(): Response {
  return page(
    "プライバシーポリシー｜myrec",
    `<h1>プライバシーポリシー</h1>
<p class="muted">最終更新日：2027年1月1日</p>
<p>myrec（以下「本サービス」）は、利用者の情報を次のとおり扱います。</p>

<h2>1. 取り扱う情報</h2>
<ul>
<li>アカウントの情報：メールアドレス、表示名、利用者が登録した場合は Speechmatics の API キー</li>
<li>会議の記録：利用者が記録した会議の音声、文字起こし、メモ、要約、議事メモ、画面のキャプチャ、参加者の名前とメールアドレス</li>
<li>Google のユーザーデータ（利用者が Google アカウントをつないだ場合だけ）：Google アカウントのメールアドレス、Google カレンダーのカレンダーの一覧、予定（題名・日時・場所・説明・会議の URL・参加者と出欠）</li>
</ul>

<h2>2. Google のユーザーデータの使い道</h2>
<p>本サービスは、Google カレンダーのデータを、次の目的だけに使います。</p>
<ul>
<li>myrec のカレンダーの画面に、利用者の予定を表示する</li>
<li>利用者の操作に応じて、予定を作成・変更・削除し、参加者を招待し、Google Meet を追加し、出欠を返事する</li>
<li>これからの会議を知らせ、会議の記録に予定の題名と参加者を付ける</li>
</ul>
<p>本サービスによる Google API から受け取った情報の使用と他のアプリへの転送は、<a href="https://developers.google.com/terms/api-services-user-data-policy">Google API サービスのユーザーデータに関するポリシー</a>（Limited Use の要件を含む）に従います。</p>
<p>Google のユーザーデータを、広告に使うこと、販売すること、利用者の操作と関係のない目的で人が読むこと、AI モデルの学習に使うことはありません。</p>

<h2>3. 保存と保護</h2>
<ul>
<li>Speechmatics の API キーを登録すると、myrec のサーバーに利用者ごとに保存します。同じアカウントの Mac アプリとブラウザ版から変更・削除できます。保存したキーは端末に返さず、会議の記録やエクスポートにも含めません。アカウントを削除するとキーも削除されます。</li>
<li>Mac アプリの翻訳字幕や iPhone アプリの同時翻訳を表示している間、myrec のサーバーは発言の原文と訳文を一時的に処理します。訳文は会議の記録やサーバーのログに保存しません。利用回数とトークン数を本文を含めずに集計します。通常の録音と原文の保存は続きます。</li>
<li>Google の許可（リフレッシュトークン）は、本サービスのサーバー（Cloudflare）に保存し、通信はすべて暗号化（HTTPS）します。</li>
<li>Google カレンダーの予定そのものは、表示のために読むだけで、サーバーには保存しません（利用者が予定から会議を記録したときは、その会議の記録に題名と参加者を残します）。</li>
<li>利用者は、myrec のカレンダーの画面の「×」で、いつでも Google アカウントを外せます。外すと、サーバーの許可を消し、Google 側の許可も取り消します。Google アカウントの設定（<a href="https://myaccount.google.com/permissions">サードパーティのアクセス</a>）からも取り消せます。</li>
</ul>

<h2>4. 第三者への提供</h2>
<p>法令に基づく場合を除き、利用者の情報を第三者に提供しません。サービスの提供のために、次の事業者のサービスを使います。</p>
<ul>
<li>Cloudflare（サーバーとデータの保存）</li>
<li>Anthropic（AI による要約・議事メモ・質問への回答・字幕の翻訳）。会議の文字起こしを送ります。字幕の翻訳では、利用者が表示を開始すると、翻訳する発言と、必要に応じて直前の発言を最大2件、文字で送ります。翻訳のために音声やメモは送りません。Google カレンダーのデータは送りません。</li>
<li>OpenAI（利用者が選んだ場合の文字起こし）</li>
<li>Speechmatics。接続確認と文字起こしの開始時に、サーバーが登録した API キーで一時キーを取得します。接続確認では音声を送りません。利用者が Speechmatics での文字起こしを選ぶと、Mac アプリから Speechmatics に会議の音声を送ります。</li>
<li>Recall.ai（利用者が録音ボットを呼んだ場合の録音）</li>
<li>Google（利用者が Google アカウントをつないだ場合のカレンダーの読み書き）</li>
</ul>

<h2>5. 削除</h2>
<p>利用者は、会議の記録を myrec の画面からいつでも削除できます。アカウントの削除を希望する場合は、本サービスの管理者に連絡してください。</p>

<h2>6. お問い合わせ</h2>
<p>本ポリシーとデータの扱いについてのお問い合わせは、Google アカウントをつなぐ画面に表示されるサポート用のメールアドレスまでご連絡ください。</p>

<h2>7. 変更</h2>
<p>本ポリシーを変更するときは、このページで知らせます。</p>`,
  );
}
