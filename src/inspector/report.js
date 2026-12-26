const fs = require("node:fs");
const path = require("node:path");
const { version } = require("../../package.json");
const { japaneseLabels, labelJa, timeframeJa } = require("../../renderer/labels");

const issueColumns = ["datetime", "symbol", "timeframe", "severity", "category", "description", "source_file"];
const dailyColumns = ["symbol", "timeframe", "date", "ticks", "candles", "expected", "missing",
  "closed", "candidates", "duplicates", "invalid", "errors", "warnings", "status"];
const coverageMethod = "Estimated unique observed grid bars / expected grid bars × 100. Expected includes New York FX session bars and any observed bars outside that session. Holiday candidates remain in the denominator; unknown calendars are N/A.";

function csvRow(values) {
  return values.map(value => '"' + String(value ?? "").replaceAll('"', '""') + '"').join(",") + "\r\n";
}

class AuditReport {
  constructor(options) {
    this.options = options;
    this.startedAt = new Date().toISOString();
    const name = "audit_" + this.startedAt.replace(/[-:]/g, "").replace("T", "_").replace(".", "_").replace("Z", "");
    fs.mkdirSync(path.join(options.outputDirectory, "reports"), { recursive: true });
    this.directory = fs.mkdtempSync(path.join(options.outputDirectory, "reports", name + "_"));
    this.fd = fs.openSync(path.join(this.directory, "issues.csv"), "w");
    this.buffer = csvRow(issueColumns);
  }

  writeIssue(issue) {
    this.buffer += csvRow(issueColumns.map(key => issue[key]));
    if (this.buffer.length >= 65536) this.flush();
  }

  flush() {
    if (this.fd !== null && this.buffer) {
      fs.writeFileSync(this.fd, this.buffer, "utf8");
      this.buffer = "";
    }
  }

  close() {
    if (this.fd === null) return;
    try { this.flush(); } finally { fs.closeSync(this.fd); this.fd = null; }
  }

  finish(results, downloadStatus, auditStatus = "completed") {
    this.close();
    const summary = {
      schema_version: "1.0.0", application_version: version, timezone: "UTC",
      started_at: this.startedAt, finished_at: new Date().toISOString(),
      download_status: downloadStatus, audit_status: auditStatus, coverage_method: coverageMethod,
      results: results.map(({ days, issue_samples, ...result }) => result)
    };
    const write = (name, contents) => fs.writeFileSync(path.join(this.directory, name), contents, "utf8");
    write("settings.json", JSON.stringify(this.options, null, 2));
    write("daily_summary.csv", csvRow(dailyColumns) + results.flatMap(result =>
      result.days.map(day => csvRow(dailyColumns.map(key => day[key] ?? result[key])))).join(""));
    write("audit_summary.json", JSON.stringify(summary, null, 2));
    const reportPath = this.options.generateReport !== false ? path.join(this.directory, "report.html") : null;
    if (reportPath) fs.writeFileSync(reportPath, renderHtml(summary, results, this.options.reportTheme), "utf8");
    return { reportPath, directory: this.directory, summary };
  }
}

function renderHtml(summary, results, preferredTheme = "system") {
  const payload = JSON.stringify({ summary, results }).replaceAll("<", "\\u003c");
  const theme = ["light", "dark", "system"].includes(preferredTheme) ? preferredTheme : "system";
  const darkPalette = `
    color-scheme:dark;--bg:#101722;--panel:#192333;--surface:#202c3e;--text:#e7edf7;--muted:#a5b5cc;
    --border:#39475d;--accent:#79aaff;--good-bg:#22483a;--good:#9aebbf;--warn-bg:#514121;--warn:#ffd986;
    --bad-bg:#562e37;--bad:#ffb3b3;--holiday-bg:#23426a;--holiday:#a8d2ff;--closed-bg:#354256;--closed:#c3cfdf;
  `;
  return `<!doctype html><html lang="ja" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Dukascopy Downloader | データ品質レポート</title>
<style>
:root{color-scheme:light;--bg:#eef2f7;--panel:#fff;--surface:#f6f8fc;--text:#182235;--muted:#526278;
--border:#d3dce8;--accent:#2563eb;--good-bg:#e1f5e9;--good:#14613a;--warn-bg:#fff2cb;--warn:#885d00;
--bad-bg:#ffe6e5;--bad:#a4262a;--holiday-bg:#e0efff;--holiday:#245593;--closed-bg:#e8edf4;--closed:#475569}
:root[data-theme=dark]{${darkPalette}}
@media(prefers-color-scheme:dark){:root[data-theme=system]{${darkPalette}}}
*{box-sizing:border-box}body{background:var(--bg);color:var(--text);font:14px/1.55 'Segoe UI','Yu Gothic UI',Meiryo,sans-serif;margin:0}
main{max-width:1200px;margin:auto;padding:25px 24px}header{display:flex;align-items:center;justify-content:space-between;gap:20px;margin-bottom:20px}h1{font-size:27px;margin:0}h2{font-size:18px;margin:0 0 13px}
.muted{color:var(--muted)}.panel{background:var(--panel);border:1px solid var(--border);border-radius:12px;padding:20px;margin:15px 0;min-width:0}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:9px;margin-top:15px}
.card{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:12px;min-width:0}.card span{font-size:12px;color:var(--muted)}.card b{display:block;font-size:17px;margin-top:6px;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
select,input,button{font:inherit;color:var(--text);padding:7px 10px;border:1px solid var(--border);border-radius:7px;background:var(--surface)}button{cursor:pointer}button:focus-visible,select:focus-visible,input:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.week,.calendar{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:6px}.week{text-align:center;margin:12px 0;color:var(--muted)}
.calendar button,.calendar .outside{min-height:68px;text-align:left;padding:7px;display:flex;flex-direction:column;justify-content:space-between;min-width:0}.calendar .outside{color:var(--muted);opacity:.55}
.calendar button span{font-size:12px}.calendar button b{font-size:14px}.calendar button[aria-pressed=true]{outline:2px solid var(--accent);outline-offset:1px}
.good{background:var(--good-bg)!important;color:var(--good)}.warn{background:var(--warn-bg)!important;color:var(--warn)}.bad{background:var(--bad-bg)!important;color:var(--bad)}.holiday{background:var(--holiday-bg)!important;color:var(--holiday)}.closed{background:var(--closed-bg)!important;color:var(--closed)}
.legend{display:flex;gap:7px;flex-wrap:wrap;margin:12px 0}.legend span{border-radius:5px;padding:4px 10px;font-size:12px}
.table-wrap{overflow:auto;border:1px solid var(--border);border-radius:8px}table{width:100%;border-collapse:collapse;font-size:12px}th,td{text-align:left;padding:10px;border-bottom:1px solid var(--border);overflow-wrap:anywhere}th{background:var(--surface);color:var(--muted)}
td:nth-child(-n+4){white-space:nowrap}td:last-child{max-width:220px;overflow-wrap:anywhere}tbody tr:last-child td{border:0}
#detail{background:var(--surface);margin-top:15px;padding:15px;border-radius:8px;border:1px solid var(--border)}#detail h3{margin:0 0 8px;font-size:16px}a{color:var(--accent)}
@media(max-width:640px){main{padding:12px}header{flex-wrap:wrap}h1{font-size:22px}.panel{padding:12px}.calendar button{min-height:55px;padding:4px}.calendar button span{font-size:10px}.calendar button b{font-size:12px}}
</style></head><body><main>
<header><div><h1>データ品質レポート</h1><p class="muted" id="meta"></p></div>
<label>外観 <select id="theme-select"><option value="system">システム設定</option><option value="light">ライト</option><option value="dark">ダーク</option></select></label></header>
<section class="panel"><h2>検証概要</h2><label>通貨ペア・時間足 <select id="symbol"></select></label><div class="cards" id="cards"></div><p id="method" class="muted"></p></section>
<section class="panel"><h2>日別品質カレンダー</h2><label>表示年月 <input type="month" id="month"></label>
<div class="legend"><span class="good">正常</span><span class="warn">要確認</span><span class="bad">異常</span><span class="holiday">祝日・短縮取引候補</span><span class="closed">休場</span></div>
<div class="week"><span>月</span><span>火</span><span>水</span><span>木</span><span>金</span><span>土</span><span>日</span></div><div class="calendar" id="calendar"></div><div id="detail">日付を選択すると詳細を表示します。</div></section>
<section class="panel" id="issues"><h2>検出された異常・参考情報</h2><p class="muted">異常の全件は <a href="issues.csv">異常一覧CSV</a>、<a href="daily_summary.csv">日別集計CSV</a>、<a href="audit_summary.json">検証概要JSON</a> から確認できます。</p>
<label>重大度 <select id="severity"><option value="ALL">すべて</option><option value="ERROR">異常</option><option value="WARNING">要確認</option><option value="INFO">参考情報</option></select></label>
<div class="table-wrap"><table><thead><tr><th>日時（UTC）</th><th>通貨ペア</th><th>時間足</th><th>重大度</th><th>分類</th><th>詳細</th><th>取得元</th></tr></thead><tbody id="rows"></tbody></table></div></section></main>
<script type="application/json" id="data">${payload}</script><script>
const japaneseLabels=${JSON.stringify(japaneseLabels)};
${labelJa.toString()}
${timeframeJa.toString()}
const {summary,results}=JSON.parse(document.getElementById('data').textContent);
const byId=id=>document.getElementById(id);
const el=(tag,txt)=>{const x=document.createElement(tag);x.textContent=txt;return x};
const symbol=byId('symbol'),month=byId('month'),severity=byId('severity'),themeSelect=byId('theme-select');
themeSelect.value=document.documentElement.dataset.theme;
themeSelect.onchange=()=>{document.documentElement.dataset.theme=themeSelect.value};
const fmt=value=>typeof value==='number'?value.toLocaleString('ja-JP'):value??'算出不可';
byId('meta').textContent='Dukascopy Downloader '+summary.application_version+' ・ UTC ・ '+new Date(summary.finished_at).toLocaleString('ja-JP',{timeZone:'UTC',hour12:false})+' ・ '+labelJa(summary.audit_status);
byId('method').textContent='推定充足率＝存在する一意の時間足 ÷ 推定期待時間足 × 100。ニューヨーク市場の週末休場を考慮します。祝日候補は期待本数に含み、銘柄の取引時間が不明な場合は算出不可です。';
results.forEach((r,i)=>{const option=el('option',r.symbol+' / '+timeframeJa(r.timeframe));option.value=i;symbol.append(option)});
const current=()=>results[Number(symbol.value)];
function issues(){
 const r=current();const rows=byId('rows');rows.replaceChildren();if(!r)return;
 for(const issue of r.issue_samples.filter(i=>severity.value==='ALL'||i.severity===severity.value)){
  const tr=el('tr','');
  for(const value of [issue.datetime,issue.symbol,timeframeJa(issue.timeframe),labelJa(issue.severity),labelJa(issue.category),issue.description,labelJa(issue.source_file)])tr.append(el('td',value));
  rows.append(tr);
 }
 if(!rows.children.length){const tr=el('tr',''),td=el('td','該当する項目はありません。');td.colSpan=7;tr.append(td);rows.append(tr)}
}
function calendar(){
 const r=current(),cal=byId('calendar');cal.replaceChildren();byId('detail').textContent='日付を選択すると詳細を表示します。';if(!r||!month.value)return;
 const [y,m]=month.value.split('-').map(Number),offset=(new Date(Date.UTC(y,m-1,1)).getUTCDay()+6)%7;
 const days=new Date(Date.UTC(y,m,0)).getUTCDate(),map=new Map(r.days.map(d=>[d.date,d]));
 for(let i=0;i<offset;i++)cal.append(el('div',''));
 for(let i=1;i<=days;i++){
  const key=month.value+'-'+String(i).padStart(2,'0'),d=map.get(key);
  if(!d){const outside=el('div',i);outside.className='outside';cal.append(outside);continue}
  const btn=el('button','');btn.className=d.status;btn.setAttribute('aria-pressed','false');btn.append(el('span',i+'日 ・ '+labelJa(d.status)),el('b',fmt(d.candles)+' 本'));cal.append(btn);
  btn.onclick=()=>{cal.querySelectorAll('button').forEach(b=>b.setAttribute('aria-pressed','false'));btn.setAttribute('aria-pressed','true');
   const box=byId('detail');box.replaceChildren(el('h3',key+' ・ '+labelJa(d.status)),el('p','ティック '+fmt(d.ticks)+' 件　｜　足 '+fmt(d.candles)+' 本　｜　欠損 '+fmt(d.missing)+' 本　｜　重複 '+fmt(d.duplicates)+' 件　｜　異常 '+fmt(d.invalid)+' 件'));
   for(const issue of d.issues)box.append(el('p',issue.datetime+' ・ '+labelJa(issue.severity)+' ・ '+labelJa(issue.category)+' ・ '+issue.description));
   if(d.errors+d.warnings>d.issues.length)box.append(el('p','残りの詳細は異常一覧CSVから確認できます。'));
  };
 }
}
function render(){
 const r=current(),cards=byId('cards');cards.replaceChildren();if(!r){cards.append(el('p','検証結果がありません。'));return}
 for(const [label,value] of [['判定',labelJa(r.status)],['取得要求期間',r.start_date+' ～ '+r.end_date],['実データ開始',r.actual_start||'なし'],['実データ終了',r.actual_end||'なし'],['ティック数',r.total_ticks],['ローソク足数',r.total_candles],['期待本数',r.expected_candles],['データ充足率',r.data_coverage===null?'算出不可':r.data_coverage.toFixed(2)+'%（推定）'],['欠損本数',r.missing_candles],['最大連続欠損（秒）',r.maximum_gap_seconds],['重複レコード',r.duplicate_records],['異常レコード',r.invalid_records],['取得エラー',r.download_errors],['デコードエラー',r.decode_errors]]){
  const card=el('div','');card.className='card';if(label==='判定')card.classList.add(({OK:'good',WARNING:'warn',ERROR:'bad',UNKNOWN:'closed'})[r.status]||'closed');
  card.append(el('span',label),el('b',fmt(value)));cards.append(card);
 }
 month.min=r.start_date.slice(0,7);month.max=r.end_date.slice(0,7);month.value=month.min;calendar();issues();
}
symbol.onchange=render;month.onchange=calendar;severity.onchange=issues;render();
</script></body></html>`;
}

module.exports = { AuditReport, renderHtml, coverageMethod };
