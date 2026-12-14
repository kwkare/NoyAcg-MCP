/**
 * 假站点：按 noymanga.com 的真实契约返回数据，用于集成测试。
 * 只实现本项目用到的端点，行为照着 docs/ 里实测过的结果写。
 */
import { createServer } from "node:http";

const nowSec = () => Math.floor(Date.now() / 1000);

export async function startMockSite() {
  const state = {
    uid: 12345,
    username: "tester",
    integral: 100,
    show: ["10", "8"],
    badges: [
      { Id: 8, Name: "諾莉亞的凝視", Img: "https://bucket.test/image/nry-bge.webp", Minimg: "", Des: "积分很高的人才有" },
      { Id: 9, Name: "丸", Img: "https://bucket.test/image/maru.webp", Minimg: "", Des: "丸" },
      { Id: 10, Name: "100 天簽到紀念", Img: "https://bucket.test/image/100d.webp", Minimg: "", Des: "签到 100 天" },
      { Id: 12, Name: "5st 紀念徽章 H", Img: "https://bucket.test/image/5sth.webp", Minimg: "", Des: "纪念" },
    ],
    posts: [
      {
        id: 78930,
        uid: 12345,
        username: "tester",
        title: "图",
        content: "[noygirl:yeah]",
        image: ["image/a.webp"],
        spoiler: "0",
        time: nowSec() - 600,
        expired: nowSec() + 7_000_000,
        like: 0,
        reply: 1,
        is_like: false,
        area: "Japan",
        platform: "web",
        edit: 0,
        su: 0,
      },
    ],
    comments: [
      {
        rid: 460550,
        cid: 78930,
        uid: 777,
        username: "other",
        content: "妈妈",
        reply_id: -1,
        root_id: 0,
        reply_num: 0,
        replies: [],
        time: nowSec() - 300,
        area: "Japan",
        platform: "web",
      },
    ],
    avatar: "avatar/12345-old.webp",
    bg: "bg/12345-old.webp",
    nextPostId: 79000,
    nextRid: 500000,
    today: false,
    continuous: 10,
    records: [{ id: 1, uid: 12345, continuous: 10, ip: "0.0.0.0", time: `${new Date().toISOString().slice(0, 10)}T00:00:00+08:00`, weekday: 2 }],
    favorites: {},
    favoriteClasses: [],
    nextClassId: 1,
    streamFavorites: [],
    pushItems: [{ bid: 66377, name: "测试漫画", create_time: nowSec() - 60, update_id: 9, read: false }],
    reading: {},
    history: [],
    pointRecords: [
      { id: 101, value: 100, time: nowSec() - 60, comment: "Sign In" },
      { id: 100, value: 200, time: nowSec() - 120, comment: "Active" },
      { id: 99, value: -50, time: nowSec() - 180, comment: "Store Buy" },
    ],
    storeItems: [
      { id: 1, name: "Noy 流媒體", des: "购买后可以获得一个月的流媒体权限", image: "/file/store/stream.webp", price: 1500, amount: 10, sort: 0 },
      { id: 2, name: "額外注冊名額", des: "增加注册名额", image: "/file/store/stream.webp", price: 2500, amount: 0, sort: 0 },
      { id: 3, name: "高級徽章", des: "一个徽章", image: "/image/badge.webp", price: 10000, amount: 0, sort: 0 },
      { id: 5, name: "100 天簽到紀念徽章", des: "签到徽章", image: "/image/100-badge.webp", price: 1000, amount: -1, sort: 0 },
    ],
    storeTime: { "1": 0, "2": 0 },
    streamAccess: true,
    streams: [
      {
        sid: 100,
        version: 1,
        name: "學生會也有洞！",
        des: "剧情简介",
        tags: "校園,喜劇",
        pages: "",
        type: 0,
        count: 4,
        time: nowSec() - 1000,
        up_time: nowSec() - 500,
        f: false,
        views: 438,
        favorites: 35,
        domain: "https://stream.test",
        series: [
          { id: 1, sid: 100, path: "1", sort: 0, created_at: nowSec() - 1000 },
          { id: 2, sid: 100, path: "2", sort: 1, created_at: nowSec() - 900 },
        ],
      },
    ],
    calls: [],
  };

  const makeBook = (bid, name = `书 ${bid}`, overrides = {}) => ({
    Bid: bid,
    Mode: 1,
    Bookname: name,
    alias: "",
    Description: "",
    Author: "作者",
    Pname: "未知",
    Ptag: "搞笑 校園",
    Otag: "原創",
    Time: nowSec() - 1000,
    Views: 100,
    Favorites: 50,
    F: state.favorites[bid] !== undefined,
    Len: 1,
    Adult: 0,
    Status: 0,
    publish_year: "",
    RatingSUM: 0,
    RatingCount: 0,
    RatingBayes: 0,
    ...overrides,
  });

  const bookDetailBook = (bid, name = "测试漫画", overrides = {}) => ({
    Bid: bid,
    Mode: 1,
    Bookname: name,
    alias: "Test Manga",
    Description: "简介",
    Author: "作者",
    Pname: "未知",
    Ptag: "搞笑 校園",
    Otag: "原創",
    Time: nowSec() - 1000,
    Views: 100,
    Favorites: 50,
    F: state.favorites[bid] !== undefined,
    Len: 1,
    Adult: 0,
    Status: 0,
    publish_year: "2022",
    RatingSUM: 9.7,
    RatingCount: 14,
    RatingBayes: 0,
    ...overrides,
  });

  const json = (res, payload) => {
    res.writeHead(200, { "content-type": "application/json;charset=utf-8" });
    res.end(JSON.stringify(payload));
  };

  const readBody = (req) =>
    new Promise((resolve) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });

  const asForm = (body) => Object.fromEntries(new URLSearchParams(body));

  const topComments = (postId) =>
    state.comments.filter((c) => c.cid === Number(postId) && c.reply_id === -1);

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://mock");
    const path = url.pathname;
    const body = await readBody(req);
    state.calls.push({ path, body, adult: req.headers["allow-adult"] });
    if (state.failPath === path) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "error" }));
      return;
    }

    // 需要登录的端点：没 cookie 一律 status=login（和真站点一致）
    const authed = String(req.headers.cookie ?? "").includes("NOY_SESSION=");
    const publicPaths = new Set(["/api/logout", "/api/upload_image", "/api/upload_avatar", "/api/upload_bg"]);
    if (!authed && path.startsWith("/api/") && !publicPaths.has(path)) {
      return json(res, { status: "login" });
    }

    // ---------------------------------------------------------------- 图片（防盗链）
    if (path.startsWith("/image/")) {
      if (path.endsWith("forbidden.webp") || !req.headers.referer) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("forbidden");
        return;
      }
      res.writeHead(200, { "content-type": "image/webp" });
      res.end(Buffer.from("RIFF0000WEBPVP8 ", "binary"));
      return;
    }

    // ---------------------------------------------------------------- 用户
    if (path === "/api/v3/userinfo") {
      return json(res, {
        status: "ok",
        userinfo: {
          Email: "tester@example.com",
          Integral: state.integral,
          Time: 1655471118,
          Uhash: "12345a",
          Uid: state.uid,
          Username: state.username,
          Avatar: state.avatar,
          Bg: state.bg,
          CommentLen: 0,
          Badge: state.badges.map((b) => ({ ...b, Id: 0 })),
          Su: 0,
        },
      });
    }
    if (path === "/api/badge") return json(res, { status: "ok", data: state.badges, show: state.show });
    if (path === "/api/v3/set_badge_show") {
      const id = asForm(body).id;
      const index = state.show.indexOf(id);
      if (index >= 0) state.show.splice(index, 1);
      else state.show.push(id);
      return json(res, { status: "ok" });
    }

    // ---------------------------------------------------------------- 首页
    if (path === "/api/home") {
      const book = (bid, name) => ({
        Bid: bid,
        Mode: 1,
        Bookname: name,
        alias: "",
        Description: "",
        Author: "作者",
        Pname: "未知",
        Ptag: "搞笑 校園",
        Otag: "原創",
        Time: nowSec() - 1000,
        Views: 100,
        Favorites: 50,
        F: false,
        Len: 1,
        Adult: 0,
        Status: 0,
        publish_year: "",
        RatingSUM: 0,
        RatingCount: 0,
        RatingBayes: 0,
      });
      return json(res, {
        status: "ok",
        bulletin: { text: "點擊廣告，救救Noy！", show: true },
        favDay: [book(1, "腦洞學生會"), book(2, "另一本")],
        readDay: [book(3, "第三本")],
        fs: [book(4, "第四本")],
        proportion: [book(5, "第五本")],
        stream: [{ sid: 100, name: "學生會也有洞！", des: "简介", tags: "校園", pages: "", type: 0, count: 4, time: nowSec(), up_time: nowSec(), f: false, views: 438, favorites: 35 }],
        tags: ["冒險", "奇幻"],
      });
    }
    if (path === "/api/v3/ads") return json(res, { status: "ok", data: [{ img: "https://bucket.test/image/ad.webp", url: "https://example.com" }] });

    // ---------------------------------------------------------------- 社区
    if (path === "/api/v3/community_list") {
      const form = asForm(body);
      const page = Number(form.page ?? 1);
      const filter = String(form.filter ?? "").trim().toLowerCase();
      // filter 就是帖子搜索：匹配标题 / 正文 / 作者名（不区分大小写）
      const matched = filter
        ? state.posts.filter((p) =>
            `${p.title} ${p.content} ${p.username}`.toLowerCase().includes(filter),
          )
        : state.posts;
      return json(res, { status: "ok", info: matched, len: matched.length, over: true, top: page === 1 });
    }
    const detail = path.match(/^\/api\/v4\/community\/post\/(\d+)$/);
    if (detail) {
      const post = state.posts.find((p) => p.id === Number(detail[1]));
      if (!post) return json(res, { status: "not_found" });
      return json(res, {
        status: "ok",
        data: {
          post,
          comments: topComments(post.id).sort((a, b) => b.time - a.time),
          comment_count: topComments(post.id).length,
          top_count: 0,
          uid: state.uid,
        },
      });
    }
    const commentsPath = path.match(/^\/api\/v4\/community\/post\/(\d+)\/comments$/);
    if (commentsPath) {
      return json(res, {
        status: "ok",
        data: {
          comments: topComments(commentsPath[1]),
          page: Number(asForm(body).page ?? 1),
          over: true,
          top_count: 0,
        },
      });
    }
    const repliesPath = path.match(/^\/api\/v4\/community\/post\/(\d+)\/comment\/(\d+)\/replies$/);
    if (repliesPath) {
      const parent = state.comments.find((c) => c.rid === Number(repliesPath[2]));
      return json(res, {
        status: "ok",
        data: { count: parent?.replies.length ?? 0, over: true, page: 1, replies: parent?.replies ?? [] },
      });
    }

    const replyPath = path.match(/^\/api\/v4\/community\/post\/(\d+)\/reply$/);
    if (replyPath) {
      const form = asForm(body);
      const postId = Number(replyPath[1]);
      const post = state.posts.find((p) => p.id === postId);
      const replyTo = Number(form.reply_id ?? -1);
      const target = state.comments.find((c) => c.rid === replyTo);
      const root = replyTo === -1 ? 0 : (target?.root_id || replyTo);
      const comment = {
        rid: state.nextRid++,
        cid: postId,
        uid: state.uid,
        username: state.username,
        content: form.text,
        reply_id: replyTo,
        root_id: root,
        reply_num: 0,
        replies: [],
        time: nowSec(),
        area: "Japan",
        platform: form.platform ?? "web",
        reply_uid: target?.uid,
        reply_username: target?.username,
        reply: target?.content,
      };
      if (target) {
        target.replies.push(comment);
        target.reply_num += 1;
      }
      state.comments.push(comment);
      if (post) post.reply += 1;
      return json(res, { status: "ok" });
    }

    if (path === "/api/v3/community_like") {
      const post = state.posts.find((p) => p.id === Number(asForm(body).cid));
      if (post) {
        post.is_like = !post.is_like;
        post.like += post.is_like ? 1 : -1;
      }
      return json(res, { status: "ok", is_like: post?.is_like ?? true });
    }

    if (path === "/api/v3/send_community") {
      const form = asForm(body);
      const post = {
        id: state.nextPostId++,
        uid: state.uid,
        username: state.username,
        title: form.title,
        content: form.content,
        image: form.image ? JSON.parse(form.image) : [],
        spoiler: "",
        time: nowSec(),
        expired: nowSec() + 7_776_000,
        like: 0,
        reply: 0,
        is_like: false,
        area: "Japan",
        platform: form.platform ?? "web",
        edit: 0,
        su: 0,
      };
      state.posts.unshift(post);
      return json(res, { status: "ok" });
    }

    if (path === "/api/v3/edit_community_post") {
      const form = asForm(body);
      const post = state.posts.find((p) => p.id === Number(form.id));
      if (post) {
        post.title = form.title;
        post.content = form.content;
        post.edit = nowSec();
      }
      return json(res, { status: "ok" });
    }

    // ---------------------------------------------------------------- 签到
    if (path === "/api/v4/signin/record") {
      return json(res, {
        status: 200,
        today: state.today,
        continuous: state.today ? state.continuous : -1,
        data: state.today ? state.records : [],
      });
    }
    if (path === "/api/v4/signin/sign") {
      if (state.today) return json(res, { status: 500, msg: "Please do not sign in too frequently" });
      state.today = true;
      state.continuous += 1;
      state.integral += 1;
      state.records.unshift({ id: 2, uid: state.uid, continuous: state.continuous, ip: "0.0.0.0", time: `${new Date().toISOString().slice(0, 10)}T00:00:00+08:00`, weekday: 3 });
      return json(res, { status: 200, continuous: state.continuous, msg: "success" });
    }

    // ---------------------------------------------------------------- 讯息
    if (path === "/api/v4/msg/count") {
      return json(res, { status: "ok", count: { all: 1, sys_msg: 0, community_reply: 1, comment_reply: 0 } });
    }
    if (path === "/api/v3/get_msg") {
      const type = asForm(body).type;
      if (type === "reply") {
        return json(res, { status: "ok", reply: { book: {}, comment: [], commentLen: 0, count: 0 } });
      }
      if (type === "community_reply") {
        return json(res, {
          status: "ok",
          community_reply: {
            community: { "78930": { id: 78930, title: "图" } },
            community_reply: [
              { rid: 460600, uid: 777, cid: 78930, username: "other", avatar: "", avatarUrl: "avatar/777-x.webp", area: "Japan", reply: -1, reply_text: "", platform: "", time: nowSec() - 60, content: "不错" },
            ],
            community_reply_len: 1,
            count: 1,
          },
        });
      }
      return json(res, { status: "ok", sysmsg: { count: 0, len: 0, msg: [] } });
    }

    // ---------------------------------------------------------------- 收藏
    if (path === "/api/v4/favorites/get") {
      const form = asForm(body);
      const page = Number(form.page ?? 1);
      const cls = String(form.class ?? "");
      const filter = String(form.filter ?? "").trim().toLowerCase();
      let entries = Object.entries(state.favorites);
      if (cls === "default") entries = entries.filter(([, value]) => value === "");
      else if (cls && cls !== "all") entries = entries.filter(([, value]) => value === cls);
      if (filter) entries = entries.filter(([bid]) => `书 ${bid} 测试漫画`.toLowerCase().includes(filter));
      const pageItems = entries.slice((page - 1) * 20, page * 20);
      return json(res, {
        status: "ok",
        count: entries.length,
        class_map: Object.fromEntries(pageItems.map(([bid, value]) => [String(bid), value])),
        data: pageItems.map(([bid]) => makeBook(Number(bid), `书 ${bid}`, { F: true })),
      });
    }
    if (path === "/api/v4/favorites/toggle") {
      const bid = String(asForm(body).bid);
      if (state.favorites[bid] !== undefined) delete state.favorites[bid];
      else state.favorites[bid] = "";
      return json(res, { status: "ok" });
    }
    if (path === "/api/v4/favorites/add") {
      const form = asForm(body);
      const bid = String(form.bid);
      const classId = String(form.class_id ?? "");
      if (!classId || (classId !== "default" && !state.favoriteClasses.some((c) => c.id === classId))) {
        return json(res, { status: "class_id_err" });
      }
      const existed = state.favorites[bid] !== undefined;
      if (!existed) state.favorites[bid] = classId === "default" ? "" : classId;
      return json(res, { status: "ok", added: !existed });
    }
    if (path === "/api/v4/favorites/delete") {
      delete state.favorites[String(asForm(body).bid)];
      return json(res, { status: "ok" });
    }
    if (path === "/api/v4/favorites/change") {
      const form = asForm(body);
      const bid = String(form.bid);
      const cls = String(form.class ?? "");
      if (state.favorites[bid] !== undefined) state.favorites[bid] = cls === "default" ? "" : cls;
      return json(res, { status: "ok" });
    }
    if (path === "/api/v4/favorites/change/batch" || path === "/api/v4/favorites/delete/batch") {
      const params = new URLSearchParams(body);
      const ids = params.getAll("book_ids");
      const isDelete = path.endsWith("/delete/batch");
      for (const bid of ids) {
        if (isDelete) delete state.favorites[bid];
        else if (state.favorites[bid] !== undefined) {
          const cls = String(params.get("class") ?? "");
          state.favorites[bid] = cls === "default" ? "" : cls;
        }
      }
      return json(res, { status: "ok" });
    }
    if (path === "/api/v4/favorites/class/get") {
      return json(res, { status: "ok", data: state.favoriteClasses });
    }
    if (path === "/api/v4/favorites/class/add") {
      const name = String(asForm(body).name ?? "");
      state.favoriteClasses.push({ id: `class-${state.nextClassId++}`, name });
      return json(res, { status: "ok" });
    }
    if (path === "/api/v4/favorites/class/edit") {
      const form = asForm(body);
      const item = state.favoriteClasses.find((c) => c.id === form.class_id);
      if (item) item.name = String(form.name ?? "");
      return json(res, { status: "ok" });
    }
    if (path === "/api/v4/favorites/class/delete") {
      const classId = String(asForm(body).class_id);
      state.favoriteClasses = state.favoriteClasses.filter((c) => c.id !== classId);
      for (const bid of Object.keys(state.favorites)) if (state.favorites[bid] === classId) state.favorites[bid] = "";
      return json(res, { status: "ok" });
    }
    if (path === "/api/v4/favorites/stream/get") {
      const data = state.streamFavorites.map((sid) => state.streams.find((s) => s.sid === sid)).filter(Boolean);
      return json(res, { status: "ok", count: data.length, data });
    }
    if (path === "/api/v4/favorites/chapter_updates") {
      let payload;
      try { payload = JSON.parse(body); } catch { payload = {}; }
      const bids = Array.isArray(payload?.bids) ? payload.bids : [];
      if (bids.length < 1 || bids.length > 20) {
        return json(res, { status: "bid_err", msg: "bids must contain 1 to 20 items" });
      }
      return json(res, { status: "ok", data: bids.map((bid) => ({ bid: Number(bid), has_update: Number(bid) % 2 === 0 })) });
    }

    // ---------------------------------------------------------------- 推送 / 阅读 / 历史
    if (path === "/api/v4/push" || path === "/api/v4/push/unread") {
      const unreadOnly = path.endsWith("/unread");
      const data = state.pushItems.filter((item) => !unreadOnly || !item.read).map(({ read, ...item }) => item);
      return json(res, { status: "ok", data });
    }
    if (path === "/api/v4/push/set/read") {
      const comicId = Number(asForm(body).comic_id);
      for (const item of state.pushItems) if (item.bid === comicId) item.read = true;
      return json(res, { status: "ok" });
    }
    const readingGet = path.match(/^\/api\/v4\/sync\/reading\/(\d+)$/);
    if (readingGet) {
      const data = state.reading[readingGet[1]] ?? null;
      return json(res, { status: "ok", has_data: Boolean(data), data, msg: data ? "" : "No reading progress on server", sync_time: nowSec() });
    }
    if (path === "/api/v4/sync/reading") {
      const form = asForm(body);
      const bid = Number(form.bid);
      const chapterId = Number(form.chapter_id);
      const data = { bid, chapter_id: chapterId, uid: state.uid, updated_at: nowSec() };
      state.reading[String(bid)] = data;
      return json(res, { status: "ok", accepted: true, has_data: true, data, msg: "", sync_time: nowSec() });
    }
    if (path === "/api/v3/history") {
      const start = Number(asForm(body).start ?? 0);
      return json(res, { status: "ok", data: state.history.slice(start, start + 20) });
    }
    if (path === "/api/v3/history/clear") {
      state.history = [];
      return json(res, { status: "ok" });
    }

    // ---------------------------------------------------------------- 积分 / 商店
    if (path === "/api/v3/point_record") {
      const page = Number(asForm(body).page ?? 1);
      return json(res, { status: "ok", data: state.pointRecords.slice((page - 1) * 40, page * 40) });
    }
    if (path === "/api/v3/store_list") {
      const page = Number(asForm(body).page ?? 1);
      const data = state.storeItems.slice((page - 1) * 40, page * 40);
      return json(res, { status: "ok", data, len: state.storeItems.length, buy: [], time: { uid: state.uid, ...state.storeTime } });
    }
    if (path === "/api/v3/buy_store") {
      const id = Number(asForm(body).id);
      const item = state.storeItems.find((x) => x.id === id);
      if (!item) return json(res, { status: "not_found" });
      const cost = Number(item.price) / 100;
      if (Number(state.integral) < cost) return json(res, { status: "amount" });
      state.integral = Number((Number(state.integral) - cost).toFixed(2));
      if (item.id === 1) state.storeTime["1"] = nowSec() + 30 * 24 * 3600;
      if (item.id === 2) state.storeTime["2"] = Number(state.storeTime["2"] ?? 0) + 1;
      return json(res, { status: "ok" });
    }

    // ---------------------------------------------------------------- 搜索 / 分类 / 榜单 / 動畫
    if (path === "/api/v4/search/fetch") {
      const form = asForm(body);
      const isStream = form.type === "stream";
      const item = isStream
        ? { id: -100, name: "搜索動畫", description: "简介", author: "", tags: ["動畫"], pname: [], otag: [], time: nowSec(), views: 10, favorites: 1, F: false, source: "stream", mode: 0, adult: 0, status: 0, publish_year: "", rating_sum: 0 }
        : { id: 30020, name: "迷迷糊糊狐狸Q", description: "简介", author: "雨隐ギド", tags: ["耽美"], pname: ["未知"], otag: ["原創"], time: nowSec() - 1000, views: 40, favorites: 4, F: false, source: "book", mode: 1, adult: 0, status: 1, publish_year: "2019", rating_sum: 10 };
      return json(res, { status: "ok", count: 1, data: [item] });
    }
    if (path === "/api/bigtaglist") {
      return json(res, { status: "ok", data: [{ tag: "奇幻", search: ["奇幻"], cover: 14465 }, { tag: "戀愛", search: ["戀愛"], cover: 14560 }] });
    }
    if (path === "/api/b1/booklist") return json(res, { status: "ok", info: [makeBook(1, "最新书")], len: 46108 });
    if (path === "/api/v4/book/random") return json(res, { status: "ok", data: [makeBook(9, "随机书")] });
    if (path === "/api/readLeaderboard" || path === "/api/favLeaderboard" || path === "/api/proportion" || path === "/api/favoritesrecommend") {
      return json(res, { status: "ok", info: [makeBook(2, "榜单书")], len: 20 });
    }
    if (path === "/api/v3/stream_list") {
      if (!state.streamAccess) return json(res, { status: "noAccess" });
      return json(res, { status: "ok", data: state.streams, len: state.streams.length });
    }
    if (path === "/api/v3/stream_info") {
      if (!state.streamAccess) return json(res, { status: "noAccess" });
      const sid = Number(asForm(body).sid);
      const stream = state.streams.find((s) => s.sid === sid) ?? state.streams[0];
      return json(res, { status: "ok", data: stream });
    }
    if (path === "/api/v3/get_stream_hash") {
      if (!state.streamAccess) return json(res, { status: "noAccess" });
      const page = Number(asForm(body).page ?? 1);
      return json(res, { status: "ok", hash: `hash-${page}` });
    }
    if (path === "/api/v3/stream_toggle_fav") {
      if (!state.streamAccess) return json(res, { status: "noAccess" });
      const sid = Number(asForm(body).sid);
      const stream = state.streams.find((s) => s.sid === sid);
      const idx = state.streamFavorites.indexOf(sid);
      if (idx >= 0) state.streamFavorites.splice(idx, 1);
      else state.streamFavorites.push(sid);
      const active = idx < 0;
      if (stream) stream.f = active;
      return json(res, { status: "ok" });
    }

    if (path === "/api/logout") return json(res, { status: "logout" });

    if (path === "/api/v3/remove_content") {
      const form = asForm(body);
      const id = Number(form.id);
      const item = form.item;
      // 真站点不校验 id / item / 重复删除，一律 ok
      if (item === "community") {
        state.posts = state.posts.filter((p) => p.id !== id);
        state.comments = state.comments.filter((c) => c.cid !== id);
      } else if (item === "community_reply") {
        state.comments = state.comments.filter((c) => c.rid !== id);
        for (const c of state.comments) c.replies = (c.replies ?? []).filter((r) => r.rid !== id);
      }
      return json(res, { status: "ok" });
    }

    // ---------------------------------------------------------------- 书籍
    const bookDetail = path.match(/^\/api\/v4\/book\/(\d+)$/);
    if (bookDetail) {
      const bid = Number(bookDetail[1]);
      return json(res, {
        status: "ok",
        uid: state.uid,
        book: {
          info: bookDetailBook(bid),
          recommend: [{ bid: 1, bookname: "推荐漫画", author: "某人", tags: "校園", views: 10, favorites: 5, mode: true, status: true }],
          translate: "",
        },
        chapters: {
          categories: [{ id: 5, name: "單話" }, { id: 6, name: "單行本" }],
          data: {
            5: [{ id: 1, name: "第01話", count: 10, sort: 0, created_at: nowSec() }, { id: 2, name: "第02話", count: 10, sort: 1, created_at: nowSec() }],
            6: [{ id: 3, name: "第01卷", count: 0, sort: 0, created_at: nowSec() }],
          },
        },
        comment: { count: 2, data: [{ cid: 11, uid: 0, username: "官方", area: "官方公告", content: "公告", reply: -1, time: nowSec() - 100, replies: [] }] },
        points: { book_price: "2", user_balance: "100.00" },
      });
    }
    const bookComments = path.match(/^\/api\/v4\/comment\/book\/(\d+)\/comments$/);
    if (bookComments) {
      return json(res, {
        status: "ok",
        data: {
          page: Number(url.searchParams.get("page") ?? 1),
          over: true,
          top_count: 1,
          comments: [
            { cid: 11, uid: 0, username: "官方", area: "官方公告", content: "公告", reply: -1, time: nowSec() - 100, replies: [] },
            { cid: 12, uid: 777, username: "other", area: "Japan", content: "好看 [noygirl:yeah]", reply: -1, time: nowSec() - 50, replies: [] },
          ],
        },
      });
    }

    // ---------------------------------------------------------------- 图床
    if (path === "/api/get_image_bucket_token") return json(res, { status: "ok", token: "tok-123==" });
    if (path === "/api/upload_avatar" || path === "/api/upload_bg") {
      const file = "12345-deadbeef.webp";
      if (path.endsWith("avatar")) state.avatar = `avatar/${file}`;
      else state.bg = `bg/${file}`;
      // 真站点就是这个形态：只有 status，没有 file
      return json(res, { status: "ok" });
    }
    if (path === "/api/upload_image") {
      const hasFile = body.includes('name="file"');
      return json(res, { status: hasFile ? "ok" : "token_format_error", file: "12345-deadbeef.webp" });
    }

    return json(res, { status: "login" });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base, state };
}
