"""从本地评审包生成可离线打开的需求看板。"""

import re
from datetime import date
from html import escape
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import quote

ROOT = Path(__file__).resolve().parent
NAME = re.compile(
    r"([0-9]{4}-[0-9]{2}-[0-9]{2})_\[(FEAT|FIX)\]_"
    r"([a-z0-9]+(?:-[a-z0-9]+)*|[㐀-䶿一-鿿]+)\.html"
)
LABELS = {"active": "未完成", "done": "已完成", "FEAT": "FEAT", "FIX": "FIX"}


class Header(HTMLParser):
    """只取文档头部，避免将原型内的 SVG 标题计入需求标题。"""

    def __init__(self):
        super().__init__()
        self.meta = {}
        self.title = ""
        self.in_title = False
        self.finished = False

    def handle_starttag(self, tag, attrs):
        if self.finished:
            return
        if tag == "body":
            self.finished = True
        elif tag == "title":
            self.in_title = True
        elif tag == "meta":
            fields = dict(attrs)
            key = (fields.get("name") or "").lower()
            self.meta[key] = (fields.get("content") or "").strip()

    def handle_endtag(self, tag):
        if tag == "head":
            self.finished = True
        if tag == "title":
            self.in_title = False

    def handle_data(self, data):
        if self.in_title and not self.finished:
            self.title += data


def scan(root):
    for status in ("active", "done"):
        for path in sorted((root / status).rglob("*.html")):
            match = NAME.fullmatch(path.name)
            if not match or not path.is_file():
                continue
            created, kind, slug = match.groups()
            try:
                date.fromisoformat(created)
            except ValueError:
                continue  # 日期不存在的文件不属于需求包。
            head = Header()
            with path.open(encoding="utf-8-sig") as source:
                while not head.finished:
                    chunk = source.read(8192)
                    if not chunk:
                        break
                    head.feed(chunk)
                head.close()
            yield {
                "path": path.relative_to(root).as_posix(),
                "created": created,
                "kind": kind,
                "status": status,
                "title": head.title.strip() or slug,
                "priority": head.meta.get("req-priority") or "未定级",
                "owner": head.meta.get("req-owner") or "未分配",
                "completed": head.meta.get("req-done-date") if status == "done" else "",
            }


def badge(key):
    return f'<span class="{key}">{LABELS[key]}</span>'


def card(path, created, kind, status, title, priority, owner, completed):
    end = f"<small>完成 {escape(completed)}</small>" if completed else ""
    return f"""<a href="{quote(path)}" data-status="{status}" data-kind="{kind}">
  {badge(kind)} {badge(status)} <small>{escape(priority)}</small>
  <h2>{escape(title)}</h2>
  <footer><small>创建 {created}</small><small>负责人 {escape(owner)}</small>{end}</footer>
</a>"""


def render(items):
    rows = sorted(items, key=lambda row: row["created"], reverse=True)
    stats = f'<div>总需求数<b>{len(rows)}</b></div>'
    for key in LABELS:
        field = "status" if key in ("active", "done") else "kind"
        count = sum(row[field] == key for row in rows)
        stats += f"<div>{badge(key)}<b>{count}</b></div>"
    cards = "\n".join(card(**row) for row in rows)
    return PAGE.format(stats=stats, cards=cards, style=STYLE, script=SCRIPT)


PAGE = """<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>需求评审看板 · DeepSeek Harness</title>
<style>{style}</style>
</head>
<body>
<main>
<header>DeepSeek Harness</header>
<h1>需求评审看板</h1>
<section aria-label="需求统计">{stats}</section>
<nav aria-label="筛选与排序">
  <div role="group" aria-label="状态" data-field="status">
    <button value="" aria-pressed="true">全部</button>
    <button value="active" aria-pressed="false">未完成</button>
    <button value="done" aria-pressed="false">已完成</button>
  </div>
  <div role="group" aria-label="类型" data-field="kind">
    <button value="" aria-pressed="true">全部</button>
    <button value="FEAT" aria-pressed="false">FEAT</button>
    <button value="FIX" aria-pressed="false">FIX</button>
  </div>
  <input type="search" aria-label="搜索需求" placeholder="搜索标题、负责人或文件名">
  <button id="sort">创建日期 ↓</button>
</nav>
<p id="count" role="status"></p>
<div id="list">{cards}</div>
<div id="empty" hidden>
  <svg width="64" height="52" viewBox="0 0 64 52" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
    <rect x="17" y="3" width="30" height="35" rx="4"/>
    <path d="M24 12h16m-16 7h11"/>
    <path d="M17 19H9L3 32v13q0 4 4 4h50q4 0 4-4V32l-6-13h-8M3 32h20q1 7 9 7t9-7h20" fill="var(--surface)"/>
  </svg>
  <h2>暂无需求</h2>
  <p>在 active/ 中创建评审文件后，运行以下命令刷新看板</p>
  <code>python docs/requirements/build_index.py</code>
</div>
<script>{script}</script>
</main>
</body>
</html>
"""

STYLE = """
:root{--bg:#f5f7fa;--surface:white;--ink:#182335;--muted:#56647a;--line:#dfe4ed;--accent:#255fc5}
@media(prefers-color-scheme:dark){
  :root{color-scheme:dark;--bg:#141820;--surface:#202630;--ink:#eff4ff;--muted:#b1bdd0;--line:#353e4f;--accent:#93baff}
}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.6 system-ui,sans-serif}
main{max-width:1080px;margin:auto;padding:6vh 4vw;overflow-wrap:anywhere}
header{color:var(--accent);font-weight:500}
h1,h2,b{font-weight:500;margin:0}
h1{font-size:28px;margin:4px 0 24px}
h2{font-size:18px;color:var(--ink);margin-top:12px}
section,#list{display:grid;gap:12px}
section{grid-template-columns:repeat(5,1fr)}
section div,a,#empty{padding:20px;border:1px solid var(--line);border-radius:14px;background:var(--surface)}
b{display:block;font-size:30px;font-variant-numeric:tabular-nums;margin-top:6px}
span{display:inline-block;font:500 13px/22px system-ui;padding:0 8px;border-radius:6px}
.active{background:#fff0ae;color:#755500}
.done{background:#cff6df;color:#076439}
.FEAT{background:#deebff;color:#154dba}
.FIX{background:#ffe2cd;color:#993c00}
nav,nav div,footer{display:flex;flex-wrap:wrap;gap:12px;align-items:center}
nav{margin-top:32px}
nav div,input,button{background:var(--surface);color:inherit;font:inherit;border:1px solid var(--line);border-radius:10px}
nav div{padding:3px;gap:2px}
button,input{padding:0 12px;height:42px}
button{cursor:pointer}
nav div button{height:34px;border:0;border-radius:7px}
button:hover,button[aria-pressed=true]{background:var(--bg);color:var(--accent)}
button[aria-pressed=true]{box-shadow:inset 0 0 0 1px var(--line);font-weight:500}
input{flex:1 1 220px;min-width:0}
#list{grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr))}
a{color:inherit;text-decoration:none}
a:hover,a:focus-visible{border-color:var(--accent)}
footer{margin-top:16px;gap:4px 16px}
small,#count,#empty{font-size:13px;color:var(--muted)}
#empty{text-align:center;padding:60px 16px}
svg{color:var(--accent)}
code{display:inline-block;padding:6px 10px;border-radius:6px;background:var(--bg)}
@media(max-width:640px){
  section{grid-template-columns:repeat(2,1fr)}
  section div{padding:12px}
  section div:first-child{grid-column:1/-1;display:flex;align-items:center;justify-content:space-between}
  b{font-size:24px;margin:0}
  nav div{width:100%}
  nav div button{flex:1;padding:0 4px}
  input{flex-basis:140px}
}
"""

SCRIPT = """
const list = document.querySelector('#list');
const rows = Array.from(list.children);
const search = document.querySelector('input');
const sort = document.querySelector('#sort');
const filters = {status: '', kind: ''};
let descending = true;

function refresh() {
  const query = search.value.trim().toLowerCase();
  let count = 0;
  for (const row of rows) {
    const text = row.textContent + ' ' + decodeURIComponent(row.getAttribute('href'));
    row.hidden = Object.entries(filters).some(([key, value]) => value && row.dataset[key] !== value)
      || !text.toLowerCase().includes(query);
    if (!row.hidden) count++;
  }
  document.querySelector('#count').textContent = rows.length && !count
    ? '没有匹配的需求，请调整筛选条件' : '共 ' + count + ' 项';
  document.querySelector('#empty').hidden = rows.length > 0;
}

for (const group of document.querySelectorAll('[data-field]')) {
  for (const button of group.children) {
    button.onclick = () => {
      filters[group.dataset.field] = button.value;
      for (const peer of group.children) peer.setAttribute('aria-pressed', peer === button);
      refresh();
    };
  }
}
search.oninput = refresh;
sort.onclick = () => {
  descending = !descending;
  sort.textContent = descending ? '创建日期 ↓' : '创建日期 ↑';
  list.replaceChildren(...(descending ? rows : rows.slice().reverse()));
};
refresh();
"""


if __name__ == "__main__":
    items = list(scan(ROOT))
    (ROOT / "index.html").write_text(render(items), encoding="utf-8")
    print(f"已生成 index.html，共 {len(items)} 项需求")
