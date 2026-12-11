# 閱讀紀錄

個人閱讀紀錄網頁。純 HTML／JavaScript，不需要建置；資料存成 GitHub repo 裡的一個 JSON 檔。

## 檔案

- `index.html`、`style.css`、`app.js`：網頁本體
- `data/books.json`：書單資料（預設路徑，可在同步設定裡改）

## 使用

1. 在 repo 的 Settings → Pages 啟用 GitHub Pages（來源選 `main` 分支根目錄）。
2. 建立一組 fine-grained 存取權杖：只選存放資料的 repo，權限 Contents 設為 Read and write。
3. 開啟網頁，點右上角「本機模式」，貼上存取權杖（儲存位置會依網址自動帶入，需要時可展開修改）。

沒有設定同步時，資料只存在該裝置的瀏覽器裡。

## 資料格式

```json
{
  "version": 1,
  "books": [
    {
      "id": "…", "title": "書名", "author": "作者", "publisher": "出版社",
      "status": "want | owned | reading | done | dropped",
      "format": "paper | readmoo | other",
      "isbn": "", "purchased": "", "started": "", "finished": "", "note": "",
      "createdAt": "…", "updatedAt": "…"
    }
  ]
}
```

刪除的書會留下 `{ "id", "deleted": true, "updatedAt" }`，讓多台裝置合併時不會把它加回來。
