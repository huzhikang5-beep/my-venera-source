// ============================================================
// Komiic 多账号漫画源（Venera）v1.9.1
// 基于 LX7kM9 v1.8.3 优化，key 保持不变，可原地覆盖升级
//
// 相对 1.8.3 的改动：
//   1. 取票不再依赖额度预检：直接整章取票，失败按账号顺序顺延（getImageLimit 返回值不稳定，不能当门禁）
//   2. 游客额度兜底：所有已登录账号都不可用后，最后尝试游客额度（可关闭）
//   3. 额度用尽只做内存级短跳过，不写盘、不跨重启；全部账号被跳过时自动清标记重试一次
//   4. 单张 ticket 刷新去重 + 账号重登去重 + 请求并发上限
//   5. ticket 本地持久化（最近 8 章），重启后短时间内重读不扣额度
//   6. 缺失 ticket 时按 kid 单张补齐，不再整章重拉
//   7. 图片/封面域名跟随 API 节点；详情页补充状态/年份标签
// ============================================================
class Komiic extends ComicSource {
    name = "Komiic"
    key = "Komiic"
    version = "1.9.1"
    minAppVersion = "1.0.0"
    // 更新地址：如自行托管，改成自己的 raw 链接
    url = "https://cdn.jsdelivr.net/gh/LX7kM9/venera-configs@main/Komiic.js"

    static API_BASE_DEFAULT = "https://komiic.cc"
    static REFERER = "https://komiic.cc/"
    static UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    static FAV_FOLDER_ID = "0"
    static GUEST = -1
    static MAX_CONCURRENT = 4
    static MAX_CACHED_CHAPTERS = 8

    // ---------- 基础 ----------

    _errMsg(e) {
        return String(e && e.message ? e.message : e)
    }

    _graphqlError(err) {
        let msg = (err && err.message) ? String(err.message) : '未知错误'
        let code = (err && err.extensions && err.extensions.code) ? String(err.extensions.code) : ''
        return (code && msg.indexOf(code) < 0) ? `${msg} [${code}]` : msg
    }

    _isAuthError(e) {
        let s = this._errMsg(e)
        return /token is expired|no token|unauthor|unauthenticated|not authenticated|expired|失效|未登[录錄]|请先登[录錄]|請先登[錄录]|401/i.test(s)
    }

    _isQuotaError(e) {
        let s = this._errMsg(e)
        if (/rate[\s_-]*limit|too many requests|429/i.test(s)) return false
        return /quota|exceeded|limit|额度|額度|次数|次數|上限/i.test(s)
    }

    /** API 基址：根据节点选择或自定义返回 */
    _apiBase() {
        let node = this.loadSetting('node_selection')
        if (node && node !== 'custom') {
            return String(node).replace(/\/+$/, '')
        }
        let custom = this.loadSetting('custom_api') || this.loadSetting('api_mirror') || Komiic.API_BASE_DEFAULT
        return String(custom).replace(/\/+$/, '')
    }

    _apiUrl(path) { return this._apiBase() + path }

    /** 封面/图片域名：跟随 API 节点，自定义镜像时回落到 komiic.cc */
    _imgHost() {
        let m = /^https?:\/\/([^\/]+)/i.exec(this._apiBase())
        let host = m ? m[1].toLowerCase() : ''
        if (host === 'komiic.com' || host.indexOf('.komiic.com') >= 0) return 'komiic.com'
        return 'komiic.cc'
    }

    _imgUrl(url) {
        if (!url) return url
        let host = this._imgHost()
        return String(url).replace(/^https?:\/\/([a-z0-9-]+\.)?komiic\.(com|cc)/i, (m, sub) => 'https://' + (sub || '') + host)
    }

    _kidFromUrl(url) {
        let m = /\/api\/image\/([^\/?#]+)/.exec(String(url))
        return m ? m[1] : null
    }

    /** 解析 komiic 的 expiresAt（纳秒精度） */
    _parseExpiresAt(s) {
        if (!s) return 0
        try {
            let t = String(s).replace(/\.(\d+)Z$/, (m, d) => '.' + d.slice(0, 3) + 'Z')
            return new Date(t).getTime() || 0
        } catch (e) { return 0 }
    }

    _isTicketExpired(rec, margin) {
        if (!rec) return true
        if (!rec.expiresAt) return false
        let exp = this._parseExpiresAt(rec.expiresAt)
        if (!exp) return false
        let m = (margin === undefined) ? 5000 : margin
        return exp - Date.now() < m
    }

    _clearApiCookies() {
        try { Network.deleteCookies(this._apiBase()) } catch (e) { console.log(`[Komiic] 清理 cookie 失败: ${e}`) }
    }

    /** 简单的并发闸门，避免短时间内打爆接口 */
    _acquireSlot() {
        if (this._slots === undefined) { this._slots = Komiic.MAX_CONCURRENT; this._waiters = [] }
        if (this._slots > 0) { this._slots--; return Promise.resolve() }
        return new Promise(resolve => { this._waiters.push(resolve) })
    }

    _releaseSlot() {
        if (this._waiters && this._waiters.length > 0) {
            let next = this._waiters.shift()
            next()
        } else {
            this._slots = (this._slots || 0) + 1
        }
    }

    async _post(url, headers, data) {
        await this._acquireSlot()
        try {
            return await Network.post(url, headers, data)
        } finally {
            this._releaseSlot()
        }
    }

    get headers() {
        let token = this.loadData("account_token_0") || this.loadData("token")
        let headers = {
            'Referer': Komiic.REFERER,
            'User-Agent': Komiic.UA,
            'Content-Type': 'application/json',
            'http_client': 'dart:io'
        }
        if (token) headers['Authorization'] = `Bearer ${token}`
        return headers
    }

    _headersForToken(token) {
        let headers = {
            'Referer': Komiic.REFERER,
            'User-Agent': Komiic.UA,
            'Content-Type': 'application/json',
            'http_client': 'dart:io'
        }
        if (token) headers['Authorization'] = `Bearer ${token}`
        return headers
    }

    init() {
        this._imageTicketCache = {}
        this._imageTicketUrls = {}
        this._imageTicketPromises = {}
        this._singleTicketPromises = {}
        this._reloginPromises = {}
        this._exhaustedAccounts = {}
        this._slots = Komiic.MAX_CONCURRENT
        this._waiters = []
        this._ticketCacheOrder = []
        this._loadPersistedState()

        let oldToken = this.loadData("token")
        if (oldToken && !this.loadData("account_token_0")) {
            this.saveData("account_token_0", oldToken)
        }
        let oldAccount = this.loadData("account")
        if (oldAccount && Array.isArray(oldAccount) && oldAccount.length >= 2) {
            let cred = this.loadData("account_credentials")
            if (!cred) {
                this.saveData("account_credentials", { email: oldAccount[0], password: oldAccount[1] })
            }
        }
    }

    _loadPersistedState() {
        // 1.9.0 曾把“额度用尽”写进 quota_state 并跨重启恢复，容易误锁账号
        // （getImageLimit 返回值并不稳定），这里清掉旧数据，不再持久化锁定状态
        try { this.deleteData && this.deleteData('quota_state') } catch (e) {}
        let order = this.loadData('ticket_cache_order')
        if (Array.isArray(order)) {
            for (let ep of order) {
                let arr = this.loadData(`ticket_cache_${ep}`)
                if (!Array.isArray(arr) || arr.length === 0) continue
                let cache = {}, urls = []
                for (let t of arr) {
                    if (!t || !t.kid || !t.ticket) continue
                    if (this._isTicketExpired(t, 0)) continue
                    cache[t.kid] = t
                    urls.push(t.url)
                }
                if (Object.keys(cache).length === 0) continue
                this._imageTicketCache[ep] = cache
                this._imageTicketUrls[ep] = urls
                this._ticketCacheOrder.push(ep)
            }
        }
    }

    // ---------- 账号池 ----------

    /** 账号下标：0=主号，1..n=附属号，-1=游客 */
    _accountIndices() {
        let list = []
        if (this.loadData('account_token_0')) list.push(0)
        let subs = this._getSubAccounts()
        for (let i = 0; i < subs.length; i++) list.push(i + 1)
        let guestOn = this.loadSetting('guest_fallback') !== false
        if (list.length === 0) list.push(Komiic.GUEST)
        else if (guestOn) list.push(Komiic.GUEST)
        return list
    }

    _accountLabel(i) {
        if (i === Komiic.GUEST) return '游客'
        if (i === 0) return '主号'
        let subs = this._getSubAccounts()
        let s = subs[i - 1]
        return (s && s.name) ? s.name : `附属${i}`
    }

    _getSubAccounts() {
        let arr = this.loadData('sub_accounts')
        if (Array.isArray(arr)) return arr
        try {
            let old = JSON.parse(this.loadSetting('sub_accounts') || '[]')
            if (Array.isArray(old) && old.length > 0) {
                this.saveData('sub_accounts', old)
                return old
            }
        } catch (e) {}
        return []
    }

    _setSubAccounts(arr) {
        this.saveData('sub_accounts', arr || [])
    }

    async _ensureToken(accountIndex) {
        if (accountIndex === Komiic.GUEST) return null
        let token = this.loadData(`account_token_${accountIndex}`)
        if (token) return token
        if (await this._reloginAccount(accountIndex)) {
            return this.loadData(`account_token_${accountIndex}`)
        }
        return null
    }

    async _reloginAccount(accountIndex) {
        if (accountIndex === Komiic.GUEST) return false
        if (this._reloginPromises[accountIndex]) return this._reloginPromises[accountIndex]
        let p = this._reloginAccountInner(accountIndex)
        this._reloginPromises[accountIndex] = p
        let clear = () => { if (this._reloginPromises[accountIndex] === p) delete this._reloginPromises[accountIndex] }
        p.then(clear, clear)
        return p
    }

    async _reloginAccountInner(accountIndex) {
        let email, password
        if (accountIndex === 0) {
            let cred = this.loadData('account_credentials')
            if (cred && cred.email) {
                email = cred.email
                password = cred.password
            } else {
                let old = this.loadData('account')
                if (Array.isArray(old) && old.length >= 2) {
                    email = old[0]
                    password = old[1]
                }
            }
        } else {
            let subs = this._getSubAccounts()
            let acc = subs[accountIndex - 1]
            if (acc) {
                email = acc.email
                password = acc.password
            }
        }
        if (!email || !password) return false
        try {
            await this.account.login(email, password, accountIndex)
            return true
        } catch (e) {
            console.log(`[Komiic] 账号 ${accountIndex} 自动重登失败: ${e}`)
            return false
        }
    }

    // ---------- 通用 GraphQL ----------

    async _queryJsonWithToken(token, query) {
        this._clearApiCookies()
        let res = await this._post(this._apiUrl("/api/query"), this._headersForToken(token), query)
        if (res.status !== 200) {
            throw `HTTP ${res.status}${res.status === 429 ? '（请求过于频繁，请稍后再试）' : ''}`
        }
        let json
        try { json = JSON.parse(res.body) } catch (e) { throw `响应解析失败: ${e}` }
        if (json.errors !== undefined && json.errors.length > 0) {
            throw this._graphqlError(json.errors[0])
        }
        return json
    }

    /** 用主账号发 GraphQL，token 过期自动重登 */
    async queryJson(query) {
        let token = this.loadData("account_token_0") || this.loadData("token")
        try {
            return await this._queryJsonWithToken(token, query)
        } catch (e) {
            if (this._isAuthError(e) && token) {
                if (await this._reloginAccount(0)) {
                    return await this._queryJsonWithToken(this.loadData("account_token_0"), query)
                }
            }
            throw this._errMsg(e)
        }
    }

    /** 解析列表接口返回的漫画对象 */
    _parseComic(comic) {
        let author = (comic.authors && comic.authors.length > 0) ? comic.authors[0].name : ''
        let tags = []
        if (comic.categories) comic.categories.forEach((c) => tags.push(c.name))
        let updateTime = new Date(comic.dateUpdated)
        let diff = Date.now() - updateTime.getTime()
        let msPerHour = 3600000
        let msPerDay = msPerHour * 24
        let desc
        if (diff < msPerHour) desc = '剛剛更新'
        else if (diff < msPerDay) desc = `${Math.floor(diff / msPerHour)}小時前更新`
        else desc = `${Math.floor(diff / msPerDay)}天前更新`
        return {
            id: comic.id,
            title: comic.title,
            subTitle: author,
            cover: this._imgUrl(comic.imageUrl),
            tags: tags,
            description: desc,
            updateTime: `${updateTime.getFullYear()}-${updateTime.getMonth() + 1}-${updateTime.getDate()}`,
            isFavorite: comic.isFavorite === true,
            status: comic.status,
            year: comic.year,
            lastChapterUpdate: comic.lastChapterUpdate
        }
    }

    async queryComics(query) {
        let operationName = query["operationName"]
        let json = await this.queryJson(query)
        let list = (json.data && json.data[operationName]) ? json.data[operationName] : []
        return { comics: list.map(c => this._parseComic(c)), maxPage: null }
    }

    // ---------- 账号 ----------

    account = {
        login: async (email, password, index = 0) => {
            this._clearApiCookies()
            let res = await this._post(this._apiUrl("/api/login"), this._headersForToken(null), { email: email, password: password })
            if (res.status !== 200) throw `登录失败 (HTTP ${res.status})`
            let body
            try { body = JSON.parse(res.body) } catch (e) { throw '登录失败: 返回数据异常' }
            if (!body.token) throw `登录失败: ${body.message || body.error || '账号或密码错误'}`
            this.saveData(`account_token_${index}`, body.token)
            if (index === 0) {
                this.saveData('account_credentials', { email: email, password: password })
                this.saveData('account', [email, password])
            }
            return "ok"
        },
        logout: (index = 0) => {
            this.deleteData(`account_token_${index}`)
            if (index === 0) this.deleteData('account_credentials')
            if (this._exhaustedAccounts) delete this._exhaustedAccounts[index]
        },
        registerWebsite: null
    }

    // ---------- 探索 ----------

    explore = [
        {
            title: "Komiic",
            type: "multiPageComicList",
            load: async (page) => {
                return await this.queryComics({
                    "operationName": "recentUpdate",
                    "variables": { "pagination": { "limit": 20, "offset": (page - 1) * 20, "orderBy": "DATE_UPDATED", "status": "", "asc": true } },
                    "query": "query recentUpdate($pagination: Pagination!) {\n recentUpdate(pagination: $pagination) {\n id\n title\n status\n year\n imageUrl\n authors {\n id\n name\n __typename\n }\n categories {\n id\n name\n __typename\n }\n dateUpdated\n monthViews\n views\n favoriteCount\n lastBookUpdate\n lastChapterUpdate\n __typename\n }\n}"
                })
            }
        }
    ]

    // ---------- 分类 ----------

    category = {
        title: "Komiic",
        enableRankingPage: true,
        parts: [
            {
                name: "主题",
                type: "fixed",
                categories: ['全部', '愛情', '神鬼', '校園', '搞笑', '生活', '懸疑', '冒險', '職場', '魔幻', '後宮', '魔法', '格鬥', '宅男', '勵志', '耽美', '科幻', '百合', '治癒', '萌系', '熱血', '競技', '推理', '雜誌', '偵探', '偽娘', '美食', '恐怖', '四格', '社會', '歷史', '戰爭', '舞蹈', '武俠', '機戰', '音樂', '體育', '黑道'],
                itemType: "category",
                categoryParams: ['0', '1', '3', '4', '5', '6', '7', '8', '10', '11', '2', '12', '13', '14', '15', '16', '17', '18', '19', '20', '21', '22', '23', '24', '25', '26', '27', '9', '28', '31', '32', '33', '34', '35', '36', '37', '40', '42']
            }
        ]
    }

    categoryComics = {
        load: async (category, param, options, page) => {
            let variables = {
                pagination: { limit: 30, offset: (page - 1) * 30, orderBy: options[0], asc: false, status: options[1] }
            }
            variables.categoryId = (param !== '0') ? [param] : []
            return await this.queryComics({
                "operationName": "comicByCategories",
                "variables": variables,
                "query": "query comicByCategories($categoryId: [ID!]!, $pagination: Pagination!) {\n comicByCategories(categoryId: $categoryId, pagination: $pagination) {\n id\n title\n status\n year\n imageUrl\n authors { id name __typename }\n categories { id name __typename }\n dateUpdated\n monthViews\n views\n favoriteCount\n lastBookUpdate\n lastChapterUpdate\n __typename\n }\n }"
            })
        },
        optionList: [
            { options: ["DATE_UPDATED-更新", "VIEWS-觀看數", "FAVORITE_COUNT-喜愛數"], notShowWhen: null, showWhen: null },
            { options: ["-全部", "ONGOING-連載中", "END-完結"], notShowWhen: null, showWhen: null }
        ],
        ranking: {
            options: ["MONTH_VIEWS-月", "VIEWS-綜合"],
            load: async (option, page) => {
                return this.queryComics({
                    "operationName": "hotComics",
                    "variables": { "pagination": { "limit": 20, "offset": (page - 1) * 20, "orderBy": option, "status": "", "asc": true } },
                    "query": "query hotComics($pagination: Pagination!) {\n hotComics(pagination: $pagination) {\n id\n title\n status\n year\n imageUrl\n authors {\n id\n name\n __typename\n }\n categories {\n id\n name\n __typename\n }\n dateUpdated\n monthViews\n views\n favoriteCount\n lastBookUpdate\n lastChapterUpdate\n __typename\n }\n}"
                })
            }
        }
    }

    // ---------- 搜索 ----------

    search = {
        load: async (keyword, options, page) => {
            let json = await this.queryJson({
                "operationName": "searchComicAndAuthorQuery",
                "variables": { "keyword": keyword },
                "query": "query searchComicAndAuthorQuery($keyword: String!) {\n searchComicsAndAuthors(keyword: $keyword) {\n comics {\n id\n title\n status\n year\n imageUrl\n authors {\n id\n name\n __typename\n }\n categories {\n id\n name\n __typename\n }\n dateUpdated\n monthViews\n views\n favoriteCount\n lastBookUpdate\n lastChapterUpdate\n __typename\n }\n authors {\n id\n name\n chName\n enName\n wikiLink\n comicCount\n views\n __typename\n }\n __typename\n }\n}"
            })
            let result = (json.data && json.data.searchComicsAndAuthors) ? json.data.searchComicsAndAuthors : {}
            let list = result.comics || []
            return { comics: list.map(c => this._parseComic(c)), maxPage: 1 }
        },
        optionList: []
    }

    // ============================================================
    // 收藏：支持心形收藏（虚拟“收藏”文件夹）和自定义文件夹
    // ============================================================
    favorites = {
        multiFolder: true,

        loadFolders: async (comicId) => {
            let json = await this.queryJson({
                "operationName": "myFolder",
                "variables": {},
                "query": "query myFolder {\n folders {\n id\n key\n name\n views\n comicCount\n dateCreated\n dateUpdated\n __typename\n }\n}"
            })

            let orderedFolders = {}
            orderedFolders[Komiic.FAV_FOLDER_ID] = "收藏"
            let folders = (json.data && json.data.folders) ? json.data.folders : []
            folders.forEach((f) => { orderedFolders[f.id] = f.name })

            let favorited = []
            if (comicId) {
                let [favJson, folderJson] = await Promise.all([
                    this.queryJson({
                        "operationName": "comicByIds",
                        "variables": { "comicIds": [comicId] },
                        "query": "query comicByIds($comicIds: [ID]!) {\n comicByIds(comicIds: $comicIds) {\n id\n isFavorite\n __typename\n }\n}"
                    }),
                    this.queryJson({
                        "operationName": "comicInAccountFolders",
                        "variables": { "comicId": comicId },
                        "query": "query comicInAccountFolders($comicId: ID!) {\n comicInAccountFolders(comicId: $comicId)\n}"
                    })
                ])
                let arr = (favJson.data && favJson.data.comicByIds) ? favJson.data.comicByIds : []
                if (arr.length > 0 && arr[0].isFavorite === true) favorited.push(Komiic.FAV_FOLDER_ID)
                let inFolders = (folderJson.data && folderJson.data.comicInAccountFolders) ? folderJson.data.comicInAccountFolders : []
                favorited = favorited.concat(inFolders)
            }
            return { folders: orderedFolders, favorited: favorited }
        },

        addOrDelFavorite: async (comicId, folderId, isAdding) => {
            let query
            if (folderId === Komiic.FAV_FOLDER_ID) {
                if (isAdding) {
                    query = {
                        "operationName": "addFavorite",
                        "variables": { "comicId": comicId },
                        "query": "mutation addFavorite($comicId: ID!) {\n  addFavorite(comicId: $comicId) {\n    __typename\n  }\n}"
                    }
                } else {
                    query = {
                        "operationName": "removeFavorite",
                        "variables": { "comicId": comicId },
                        "query": "mutation removeFavorite($comicId: ID!) {\n  removeFavorite(comicId: $comicId)\n}"
                    }
                }
            } else {
                query = isAdding
                    ? {
                        "operationName": "addComicToFolder",
                        "variables": { "comicId": comicId, "folderId": folderId },
                        "query": "mutation addComicToFolder($comicId: ID!, $folderId: ID!) {\n  addComicToFolder(comicId: $comicId, folderId: $folderId)\n}"
                    }
                    : {
                        "operationName": "removeComicToFolder",
                        "variables": { "comicId": comicId, "folderId": folderId },
                        "query": "mutation removeComicToFolder($comicId: ID!, $folderId: ID!) {\n  removeComicToFolder(comicId: $comicId, folderId: $folderId)\n}"
                    }
            }
            await this.queryJson(query)
            return "ok"
        },

        addFolder: async (name) => {
            await this.queryJson({
                "operationName": "createFolder",
                "variables": { "name": name },
                "query": "mutation createFolder($name: String!) {\n  createFolder(name: $name) {\n    id\n    key\n    name\n    account {\n      id\n      nickname\n      __typename\n    }\n    comicCount\n    views\n    dateCreated\n    dateUpdated\n    __typename\n  }\n}"
            })
            return "ok"
        },

        deleteFolder: async (folderId) => {
            if (folderId === Komiic.FAV_FOLDER_ID) return "ok"
            await this.queryJson({
                "operationName": "removeFolder",
                "variables": { "folderId": folderId },
                "query": "mutation removeFolder($folderId: ID!) {\n  removeFolder(folderId: $folderId)\n}"
            })
            return "ok"
        },

        loadComics: async (page, folder) => {
            if (folder === Komiic.FAV_FOLDER_ID) {
                let json = await this.queryJson({
                    "operationName": "favoritesV2",
                    "variables": { "pagination": { "limit": 30, "offset": (page - 1) * 30, "orderBy": "FAVORITE_ADDED", "asc": false } },
                    "query": "query favoritesV2($pagination: Pagination!) {\n favoritesV2(pagination: $pagination) {\n id\n comicId\n dateAdded\n lastAccess\n __typename\n }\n}"
                })
                let favs = (json.data && json.data.favoritesV2) ? json.data.favoritesV2 : []
                if (!favs || favs.length === 0) return { comics: [], maxPage: 1 }
                let ids = favs.map(f => f.comicId)
                let res = await this.queryComics({
                    "operationName": "comicByIds",
                    "variables": { "comicIds": ids },
                    "query": "query comicByIds($comicIds: [ID]!) {\n comicByIds(comicIds: $comicIds) {\n id\n title\n status\n year\n imageUrl\n authors {\n id\n name\n __typename\n }\n categories {\n id\n name\n __typename\n }\n dateUpdated\n monthViews\n views\n favoriteCount\n lastBookUpdate\n lastChapterUpdate\n __typename\n }\n}"
                })
                let order = {}
                ids.forEach((cid, i) => { order[cid] = i })
                res.comics.sort((a, b) => (order[a.id] === undefined ? 9999 : order[a.id]) - (order[b.id] === undefined ? 9999 : order[b.id]))
                res.maxPage = favs.length < 30 ? page : page + 1
                return res
            } else {
                let json = await this.queryJson({
                    "operationName": "folderComicIds",
                    "variables": {
                        "folderId": folder,
                        "pagination": { "limit": 30, "offset": (page - 1) * 30, "orderBy": "DATE_UPDATED", "status": "", "asc": true }
                    },
                    "query": "query folderComicIds($folderId: ID!, $pagination: Pagination!) {\n  folderComicIds(folderId: $folderId, pagination: $pagination) {\n    folderId\n    key\n    comicIds\n    __typename\n  }\n}"
                })
                let ids = (json.data && json.data.folderComicIds && json.data.folderComicIds.comicIds) ? json.data.folderComicIds.comicIds : []
                if (ids.length === 0) return { comics: [], maxPage: 1 }
                let res = await this.queryComics({
                    "operationName": "comicByIds",
                    "variables": { "comicIds": ids },
                    "query": "query comicByIds($comicIds: [ID]!) {\n  comicByIds(comicIds: $comicIds) {\n    id\n    title\n    status\n    year\n    imageUrl\n    authors {\n      id\n      name\n      __typename\n    }\n    categories {\n      id\n      name\n      __typename\n    }\n    dateUpdated\n    monthViews\n    views\n    favoriteCount\n    lastBookUpdate\n    lastChapterUpdate\n    __typename\n  }\n}"
                })
                res.maxPage = ids.length < 30 ? page : page + 1
                return res
            }
        }
    }

    // ---------- 单个漫画 ----------

    comic = {
        loadInfo: async (id) => {
            let [recJson, chapJson] = await Promise.all([
                this.queryJson({ "operationName": "recommendComicById", "variables": { "comicId": id }, "query": "query recommendComicById($comicId: ID!) {\n recommendComicById(comicId: $comicId)\n}" }),
                this.queryJson({ "operationName": "chapterByComicId", "variables": { "comicId": id }, "query": "query chapterByComicId($comicId: ID!) {\n chaptersByComicId(comicId: $comicId) {\n id\n serial\n type\n dateCreated\n dateUpdated\n size\n __typename\n }\n}" })
            ])
            let recommend = (recJson.data && recJson.data.recommendComicById) ? recJson.data.recommendComicById.slice() : []
            if (recommend.indexOf(id) < 0) recommend.push(id)
            let all = (chapJson.data && chapJson.data.chaptersByComicId) ? chapJson.data.chaptersByComicId : []
            let books = [], chapters = []
            all.forEach((c) => { if (c.type === 'book') books.push(c); else chapters.push(c) })
            let chapMap = new Map()
            books.forEach((c) => chapMap.set(c.id, '卷' + c.serial))
            chapters.forEach((c) => chapMap.set(c.id, c.serial))

            let res = await this.queryComics({
                "operationName": "comicByIds", "variables": { "comicIds": recommend },
                "query": "query comicByIds($comicIds: [ID]!) {\n comicByIds(comicIds: $comicIds) {\n id\n title\n status\n year\n imageUrl\n isFavorite\n authors {\n id\n name\n __typename\n }\n categories {\n id\n name\n __typename\n }\n dateUpdated\n monthViews\n views\n favoriteCount\n lastBookUpdate\n lastChapterUpdate\n __typename\n }\n}"
            })
            let info = res.comics.length > 0 ? res.comics.pop() : null
            if (!info) throw '未找到漫画信息'

            let statusText = info.status === 'END' ? '完結' : (info.status === 'ONGOING' ? '連載中' : '未知')
            let tagMap = {}
            tagMap['狀態'] = [statusText]
            if (info.year) tagMap['年份'] = [String(info.year)]
            if (info.subTitle) tagMap['作者'] = [info.subTitle]
            if (info.tags && info.tags.length > 0) tagMap['標籤'] = info.tags

            let url = `${this._apiBase()}/comic/${id}`
            return {
                title: info.title,
                cover: info.cover,
                tags: tagMap,
                chapters: chapMap,
                recommend: res.comics,
                updateTime: info.updateTime,
                isFavorite: info.isFavorite,
                url: url
            }
        },

        loadEp: async (comicId, epId) => {
            let urls = await this._loadChapterUrls(epId)
            return { images: urls }
        },

        onImageLoad: async (url, comicId, epId) => {
            let headers = {
                'user-agent': Komiic.UA,
                'referer': `${this._apiBase()}/comic/${comicId}/chapter/${epId}/images/all`,
                'http_client': 'dart:io'
            }
            let kid = this._kidFromUrl(url)
            let cache = this._imageTicketCache[epId] || {}
            let entry = kid ? cache[kid] : null
            if (!entry) {
                for (let k in cache) {
                    if (cache[k] && cache[k].url === url) { entry = cache[k]; kid = k; break }
                }
            }
            if (!entry || this._isTicketExpired(entry)) {
                let targetKid = kid || (entry && entry.kid)
                if (targetKid) {
                    try {
                        let t = await this._refreshSingleTicket(targetKid)
                        if (t) {
                            let rec = {
                                kid: t.kid || targetKid,
                                ticket: t.ticket,
                                expiresAt: t.expiresAt,
                                url: this._imgUrl(t.url || `${this._apiBase()}/api/image/${t.kid || targetKid}`)
                            }
                            cache[rec.kid] = rec
                            this._imageTicketCache[epId] = cache
                            this._touchTicketCache(epId)
                            entry = rec
                        }
                    } catch (e) {
                        console.log(`[Komiic] 刷新单张 ticket 失败 (${targetKid}): ${this._errMsg(e)}`)
                    }
                }
            }
            if (entry && entry.ticket) headers['X-Image-Ticket'] = entry.ticket
            return { headers: headers }
        },

        loadComments: async (comicId, subId, page, replyTo) => {
            let operationName = replyTo ? "messageChan" : "getMessagesByComicId"
            let promise = replyTo
                ? this.queryJson({ "operationName": "messageChan", "variables": { "messageId": replyTo }, "query": "query messageChan($messageId: ID!) {\n messageChan(messageId: $messageId) {\n id\n comicId\n account {\n id\n nickname\n profileText\n profileTextColor\n profileBackgroundColor\n profileImageUrl\n __typename\n }\n message\n replyTo {\n id\n __typename\n }\n upCount\n downCount\n dateUpdated\n dateCreated\n __typename\n }\n}" })
                : this.queryJson({ "operationName": "getMessagesByComicId", "variables": { "comicId": comicId, "pagination": { "limit": 100, "offset": (page - 1) * 100, "orderBy": "DATE_UPDATED", "asc": true } }, "query": "query getMessagesByComicId($comicId: ID!, $pagination: Pagination!) {\n getMessagesByComicId(comicId: $comicId, pagination: $pagination) {\n id\n comicId\n account {\n id\n nickname\n profileText\n profileTextColor\n profileBackgroundColor\n profileImageUrl\n __typename\n }\n message\n replyTo {\n id\n message\n account {\n id\n nickname\n profileText\n profileTextColor\n profileBackgroundColor\n profileImageUrl\n __typename\n }\n __typename\n }\n upCount\n downCount\n dateUpdated\n dateCreated\n __typename\n }\n}" })
            let json = await promise
            let list = (json.data && json.data[operationName]) ? json.data[operationName] : []
            return {
                comments: list.map(e => ({
                    userName: e.account ? e.account.nickname : '',
                    avatar: e.account ? e.account.profileImageUrl : '',
                    content: e.message,
                    time: e.dateUpdated,
                    replyCount: 0,
                    id: e.id
                })),
                maxPage: replyTo ? 1 : (list.length < 100 ? page : page + 1)
            }
        },

        sendComment: async (comicId, subId, content, replyTo) => {
            if (!replyTo) replyTo = "0"
            await this.queryJson({ "operationName": "addMessageToComic", "variables": { "comicId": comicId, "message": content, "replyToId": replyTo }, "query": "mutation addMessageToComic($comicId: ID!, $replyToId: ID!, $message: String!) {\n  addMessageToComic(message: $message, comicId: $comicId, replyToId: $replyToId) {\n    id\n    message\n    comicId\n    account {\n      id\n      nickname\n      __typename\n    }\n    replyTo {\n      id\n      message\n      account {\n        id\n        nickname\n        profileText\n        profileTextColor\n        profileBackgroundColor\n        profileImageUrl\n        __typename\n      }\n      __typename\n    }\n    dateCreated\n    dateUpdated\n    __typename\n  }\n}" })
            return "ok"
        },

        // 链接解析跳转
        link: {
            domains: ['komiic.cc', 'komiic.com'],
            linkToId: (url) => {
                let match = String(url).match(/\/comic\/(\d+)/)
                return match ? match[1] : null
            }
        }
    }

    // ============================================================
    // 图片 ticket 与额度池
    // ============================================================

    _quotaFromLimit(lim) {
        if (!lim) return 0
        let limit = parseInt(lim.limit, 10)
        let usage = parseInt(lim.usage, 10)
        if (!(limit > 0)) return 0
        if (!(usage >= 0)) usage = 0
        return Math.max(0, limit - usage)
    }

    _isExhausted(accountIndex) {
        let e = this._exhaustedAccounts[accountIndex]
        if (!e) return false
        if (Date.now() < e.until) return true
        delete this._exhaustedAccounts[accountIndex]
        return false
    }

    // 只在“真实取票报额度错误”后才标记；仅存内存，重启即清，避免一次误判锁死账号
    async _markExhausted(accountIndex, limit) {
        let resetSec = 0
        let lim = limit
        if (!lim) {
            try { lim = await this.getImageLimit(accountIndex) } catch (e) {
                console.log(`[Komiic] 获取额度重置时间失败: ${this._errMsg(e)}`)
            }
        }
        if (lim) resetSec = parseInt(lim.resetInSeconds, 10) || 0
        // getImageLimit 的 resetInSeconds 不稳定（可能 0 也可能 86400），做上下限裁剪
        let cooldownSec = resetSec > 0 ? Math.min(Math.max(resetSec, 60), 24 * 3600) : 10 * 60
        let until = Date.now() + cooldownSec * 1000
        this._exhaustedAccounts[accountIndex] = { until: until }
        console.log(`[Komiic] ${this._accountLabel(accountIndex)} 额度用尽，${new Date(until).toLocaleTimeString()} 后再试`)
    }

    async getImageLimit(accountIndex = 0) {
        for (let attempt = 0; attempt < 2; attempt++) {
            let token = null
            if (accountIndex !== Komiic.GUEST) {
                token = this.loadData(`account_token_${accountIndex}`)
                if (!token && await this._reloginAccount(accountIndex)) {
                    token = this.loadData(`account_token_${accountIndex}`)
                }
                if (!token) throw 'no token (登录失败)'
            }
            this._clearApiCookies()
            let res = await this._post(this._apiUrl("/api/query"), this._headersForToken(token), {
                "operationName": "getImageLimit",
                "variables": {},
                "query": "query getImageLimit {\n getImageLimit {\n usage\n limit\n resetInSeconds\n }\n}"
            })
            if (res.status !== 200) throw `HTTP ${res.status}`
            let json
            try { json = JSON.parse(res.body) } catch (e) { throw `响应解析失败: ${e}` }
            if (json.errors !== undefined && json.errors.length > 0) {
                let msg = this._graphqlError(json.errors[0])
                if (attempt === 0 && accountIndex !== Komiic.GUEST && this._isAuthError(msg)) {
                    if (await this._reloginAccount(accountIndex)) continue
                }
                throw msg
            }
            return (json.data && json.data.getImageLimit) ? json.data.getImageLimit : { usage: 0, limit: 0, resetInSeconds: 0 }
        }
        throw 'getImageLimit failed'
    }

    /** 用指定账号整章取票（一次请求，消耗 = 章节图片数） */
    async _requestChapterTickets(accountIndex, epId) {
        let token = await this._ensureToken(accountIndex)
        if (accountIndex !== Komiic.GUEST && !token) throw 'no token (登录失败)'
        this._clearApiCookies()
        let res = await this._post(this._apiUrl("/api/query"), this._headersForToken(token), {
            "operationName": "imageTicketsByChapterId",
            "variables": { "chapterId": epId },
            "query": "query imageTicketsByChapterId($chapterId: ID!) {\n imageTicketsByChapterId(chapterId: $chapterId) {\n url\n ticket\n kid\n width\n height\n expiresAt\n __typename\n }\n}"
        })
        if (res.status !== 200) throw `HTTP ${res.status}${res.status === 429 ? '（请求过于频繁）' : ''}`
        let json
        try { json = JSON.parse(res.body) } catch (e) { throw `响应解析失败: ${e}` }
        if (json.errors !== undefined && json.errors.length > 0) throw this._graphqlError(json.errors[0])
        let list = (json.data && json.data.imageTicketsByChapterId) ? json.data.imageTicketsByChapterId : null
        if (!Array.isArray(list)) throw '接口未返回图片列表'
        return list
    }

    /** 用指定账号单张取票（消耗 1 张额度） */
    async _requestSingleTicket(accountIndex, kid) {
        let token = await this._ensureToken(accountIndex)
        if (accountIndex !== Komiic.GUEST && !token) throw 'no token (登录失败)'
        this._clearApiCookies()
        let res = await this._post(this._apiUrl("/api/query"), this._headersForToken(token), {
            "operationName": "getImageTicket",
            "variables": { "kid": kid },
            "query": "query getImageTicket($kid: String!) {\n getImageTicket(kid: $kid) {\n url\n ticket\n kid\n width\n height\n expiresAt\n __typename\n }\n}"
        })
        if (res.status !== 200) throw `HTTP ${res.status}${res.status === 429 ? '（请求过于频繁）' : ''}`
        let json
        try { json = JSON.parse(res.body) } catch (e) { throw `响应解析失败: ${e}` }
        if (json.errors !== undefined && json.errors.length > 0) throw this._graphqlError(json.errors[0])
        let t = (json.data && json.data.getImageTicket) ? json.data.getImageTicket : null
        if (!t || !t.ticket) throw '未返回 ticket'
        return t
    }

    // ---------- ticket 缓存与持久化 ----------

    _hasFreshTicket(cache) {
        for (let k in cache) {
            if (cache[k] && !this._isTicketExpired(cache[k])) return true
        }
        return false
    }

    _applyTickets(epId, tickets) {
        let cache = this._imageTicketCache[epId] || {}
        let urls = []
        for (let t of tickets) {
            if (!t || !t.kid || !t.ticket) continue
            let rec = {
                kid: t.kid,
                ticket: t.ticket,
                expiresAt: t.expiresAt,
                url: this._imgUrl(t.url || `${this._apiBase()}/api/image/${t.kid}`)
            }
            cache[t.kid] = rec
            urls.push(rec.url)
        }
        this._imageTicketCache[epId] = cache
        this._imageTicketUrls[epId] = urls
        this._touchTicketCache(epId)
    }

    _touchTicketCache(epId) {
        let order = this._ticketCacheOrder.filter(x => x !== epId)
        order.push(epId)
        while (order.length > Komiic.MAX_CACHED_CHAPTERS) {
            let old = order.shift()
            delete this._imageTicketCache[old]
            delete this._imageTicketUrls[old]
            try { this.deleteData(`ticket_cache_${old}`) } catch (e) {}
        }
        this._ticketCacheOrder = order
        try { this.saveData('ticket_cache_order', order) } catch (e) {}
        let cache = this._imageTicketCache[epId]
        if (!cache) return
        let arr = []
        for (let k in cache) {
            let r = cache[k]
            if (r && !this._isTicketExpired(r, 0)) arr.push(r)
        }
        try { this.saveData(`ticket_cache_${epId}`, arr) } catch (e) {}
    }

    async _loadChapterUrls(epId) {
        let cache = this._imageTicketCache[epId]
        if (cache && this._hasFreshTicket(cache)) {
            let urls = this._imageTicketUrls[epId]
            if (urls && urls.length > 0) return urls
        }
        await this._fetchImageTickets(epId)
        return this._imageTicketUrls[epId] || []
    }

    _fetchImageTickets(epId) {
        if (this._imageTicketPromises[epId]) return this._imageTicketPromises[epId]
        let p = this._fetchImageTicketsInner(epId).then(tickets => {
            this._applyTickets(epId, tickets)
            return tickets
        })
        this._imageTicketPromises[epId] = p
        let clear = () => { if (this._imageTicketPromises[epId] === p) delete this._imageTicketPromises[epId] }
        p.then(clear, clear)
        return p
    }

    /**
     * 取整章 ticket：
     *  直接按账号顺序请求 imageTicketsByChapterId（与原版一致，不做额度预检），
     *  账号报额度用尽就临时跳过、换下一个；重登、游客兜底都在这条链路上。
     */
    async _fetchImageTicketsInner(epId) {
        let accounts = this._accountIndices()
        // 直接整章取票（与原版一致）：不做额度预检。getImageLimit 返回值并不稳定
        // （usage / resetInSeconds 会在多次查询间跳变），拿它当门禁会误挡住有额度的账号
        let usable = accounts.filter(idx => !this._isExhausted(idx))
        if (usable.length === 0) {
            // 本地标记全部“用尽”：清掉标记再试一轮，避免一次误判导致一直不可用
            this._exhaustedAccounts = {}
            usable = accounts
        }
        let lastErr = null

        for (let idx of usable) {
            let msg = null
            try {
                let tickets = await this._requestChapterTickets(idx, epId)
                if (tickets.length > 0) return tickets
                msg = '章节图片列表为空'
            } catch (e) {
                msg = this._errMsg(e)
                console.log(`[Komiic] ${this._accountLabel(idx)} 整章取票失败: ${msg}`)
                if (this._isAuthError(msg) && idx !== Komiic.GUEST && await this._reloginAccount(idx)) {
                    try {
                        let tickets = await this._requestChapterTickets(idx, epId)
                        if (tickets.length > 0) return tickets
                        msg = '章节图片列表为空'
                    } catch (e2) {
                        msg = this._errMsg(e2)
                        console.log(`[Komiic] ${this._accountLabel(idx)} 重登后取票仍失败: ${msg}`)
                    }
                }
            }
            lastErr = msg
            if (this._isQuotaError(msg)) await this._markExhausted(idx)
        }

        throw lastErr ? `取票失败: ${lastErr}` : '没有可用账号'
    }

    /** 单张 ticket 刷新：同 kid 并发去重，按账号优先级切换 */
    _refreshSingleTicket(kid) {
        if (this._singleTicketPromises[kid]) return this._singleTicketPromises[kid]
        let p = this._refreshSingleTicketInner(kid)
        this._singleTicketPromises[kid] = p
        let clear = () => { if (this._singleTicketPromises[kid] === p) delete this._singleTicketPromises[kid] }
        p.then(clear, clear)
        return p
    }

    async _refreshSingleTicketInner(kid) {
        let accounts = this._accountIndices()
        let usable = accounts.filter(idx => !this._isExhausted(idx))
        if (usable.length === 0) {
            this._exhaustedAccounts = {}
            usable = accounts
        }
        let lastErr = null
        for (let idx of usable) {
            let retried = false
            while (true) {
                try {
                    return await this._requestSingleTicket(idx, kid)
                } catch (e) {
                    let msg = this._errMsg(e)
                    lastErr = msg
                    if (this._isAuthError(msg) && !retried && idx !== Komiic.GUEST) {
                        retried = true
                        if (await this._reloginAccount(idx)) continue
                        await this._markExhausted(idx)
                        break
                    }
                    if (this._isQuotaError(msg)) {
                        await this._markExhausted(idx)
                        break
                    }
                    console.log(`[Komiic] ${this._accountLabel(idx)} 单张取票失败: ${msg}`)
                    break
                }
            }
        }
        throw lastErr ? `刷新图片 ticket 失败：${lastErr}` : '没有可用账号'
    }

    // ============================================================
    // 设置
    // ============================================================

    settings = {
        help: {
            title: "使用帮助",
            type: "callback",
            buttonText: "查看帮助",
            callback: () => {
                UI.showDialog("Komiic 多账号帮助",
`• 主账号：通过应用内标准登录入口登录，负责收藏 / 评论等操作
• 收藏：支持两种方式
  - 「收藏」文件夹 = 心形收藏，使用 addFavorite/removeFavorite
  - 自建文件夹 = 书柜文件夹，使用 addComicToFolder/removeComicToFolder
• 附属账号：点「添加附属账号」添加，仅用于看图额度池，看图时自动登录
• 看某章时按「主号 → 附属号 → 游客」顺序直接整章取票，谁先成谁出图，不做额度预检
• 某账号报额度用尽只会在本次运行内临时跳过（重启即清），不会把账号长期锁住
• 所有已登录账号不可用后，自动用「游客」额度兜底（可在设置关闭，约 300 张/日）
• ticket 会缓存并持久化最近 8 章，重启后短时间内重读不重复扣额度
• 密码以明文存储，请注意设备安全`, [{ text: "知道了", callback: () => {} }])
            }
        },
        node_selection: {
            title: "节点选择",
            type: "select",
            options: [
                { value: "https://komiic.com", text: "主站 (komiic.com)" },
                { value: "https://komiic.cc", text: "中国大陆线路 (komiic.cc，速度更稳定)" },
                { value: "custom", text: "自定义（使用下方 API 地址）" }
            ],
            default: "https://komiic.cc"
        },
        custom_api: {
            title: "API 地址（自定义）",
            type: "input",
            validator: null,
            default: "https://komiic.cc",
            description: "当节点选择为「自定义」时，使用此地址"
        },
        guest_fallback: {
            title: "游客额度兜底",
            type: "switch",
            default: true,
            description: "所有已登录账号额度用尽后，再尝试未登录的游客额度（每日约 300 张）"
        },
        add_sub_account: {
            title: "添加附属账号",
            type: "callback",
            buttonText: "添加附属账号（弹窗输入）",
            callback: async () => {
                let name = await UI.showInputDialog("附属账号 - 显示名称", (v) => v && v.trim() ? null : "名称不能为空")
                if (!name) return
                name = name.trim()
                let email = await UI.showInputDialog("附属账号 - 邮箱", (v) => v && v.indexOf("@") > 0 ? null : "邮箱格式不正确")
                if (!email) return
                email = email.trim()
                let password = await UI.showInputDialog("附属账号 - 密码", (v) => v ? null : "密码不能为空")
                if (!password) return
                let subs = this._getSubAccounts()
                subs.push({ name: name, email: email, password: password })
                this._setSubAccounts(subs)
                UI.showMessage(`已添加附属账号「${name}」，下次看图时会自动登录`)
            }
        },
        manage_sub_accounts: {
            title: "管理附属账号",
            type: "callback",
            buttonText: "查看 / 删除附属账号",
            callback: async () => {
                let subs = this._getSubAccounts()
                if (subs.length === 0) { UI.showMessage("还没有附属账号，请先点「添加附属账号」"); return }
                let options = subs.map((s, i) => `${i + 1}. ${s.name} (${s.email})`)
                options.push("清空全部附属账号")
                let idx = await UI.showSelectDialog("选择要删除的附属账号", options)
                if (idx === null || idx === undefined) return
                if (idx === subs.length) {
                    UI.showDialog("确认清空", `将删除全部 ${subs.length} 个附属账号配置及其 token，确定？`, [
                        { text: "清空", style: "danger", callback: () => {
                            for (let i = 0; i < subs.length; i++) this.deleteData(`account_token_${i + 1}`)
                            this._setSubAccounts([])
                            this._exhaustedAccounts = {}
                            UI.showMessage("已清空全部附属账号")
                        }},
                        { text: "取消", callback: () => {} }
                    ])
                    return
                }
                let target = subs[idx]
                UI.showDialog("确认删除", `删除「${target.name}」(${target.email})？`, [
                    { text: "删除", style: "danger", callback: () => {
                        for (let i = idx; i < subs.length - 1; i++) {
                            let t = this.loadData(`account_token_${i + 2}`)
                            if (t) this.saveData(`account_token_${i + 1}`, t)
                            else this.deleteData(`account_token_${i + 1}`)
                        }
                        this.deleteData(`account_token_${subs.length}`)
                        subs.splice(idx, 1)
                        this._setSubAccounts(subs)
                        this._exhaustedAccounts = {}
                        UI.showMessage(`已删除「${target.name}」`)
                    }},
                    { text: "取消", callback: () => {} }
                ])
            }
        },
        show_image_quota: {
            title: "查看今日图片额度",
            type: "callback",
            buttonText: "查询所有账号额度",
            callback: async () => {
                let accounts = this._accountIndices()
                let lines = await Promise.all(accounts.map(async (idx) => {
                    let label = this._accountLabel(idx)
                    let exhausted = this._isExhausted(idx) ? "（已用尽）" : ""
                    try {
                        let lim = await this.getImageLimit(idx)
                        let remain = this._quotaFromLimit(lim)
                        let resetH = ((parseInt(lim.resetInSeconds, 10) || 0) / 3600).toFixed(1)
                        return `[${label}]${exhausted} 剩余 ${remain} / ${lim.limit}，约 ${resetH} 小时后重置`
                    } catch (e) {
                        return `[${label}]${exhausted} 查询失败: ${this._errMsg(e)}`
                    }
                }))
                UI.showDialog("今日图片额度", lines.join("\n"), [{ text: "知道了", callback: () => {} }])
            }
        }
    }

    // ============================================================
    // 翻译
    // ============================================================

    translation = {
        'zh_CN': {
            'Komiic 多账号': 'Komiic 多账号',
            '节点选择': '节点选择',
            'API 地址（自定义）': 'API 地址（自定义）',
            '使用帮助': '使用帮助', '查看帮助': '查看帮助',
            '游客额度兜底': '游客额度兜底',
            '添加附属账号': '添加附属账号', '添加附属账号（弹窗输入）': '添加附属账号（弹窗输入）',
            '管理附属账号': '管理附属账号', '查看 / 删除附属账号': '查看 / 删除附属账号',
            '查看今日图片额度': '查看今日图片额度', '查询所有账号额度': '查询所有账号额度',
            '主题': '主题', '主号': '主号'
        },
        'zh_TW': {
            'Komiic 多账号': 'Komiic 多帳號',
            '节点选择': '節點選擇',
            'API 地址（自定义）': 'API 地址（自定義）',
            '使用帮助': '使用說明', '查看帮助': '查看說明',
            '游客额度兜底': '遊客額度兜底',
            '添加附属账号': '添加附屬帳號', '添加附属账号（弹窗输入）': '添加附屬帳號（彈窗輸入）',
            '管理附属账号': '管理附屬帳號', '查看 / 删除附属账号': '查看 / 刪除附屬帳號',
            '查看今日图片额度': '查看今日圖片額度', '查询所有账号额度': '查詢所有帳號額度',
            '主题': '主題', '主号': '主號'
        },
        'en': {
            'Komiic 多账号': 'Komiic Multi-Account',
            '节点选择': 'Node Selection',
            'API 地址（自定义）': 'API URL (Custom)',
            '使用帮助': 'Help', '查看帮助': 'View Help',
            '游客额度兜底': 'Guest quota fallback',
            '添加附属账号': 'Add sub-account', '添加附属账号（弹窗输入）': 'Add sub-account (dialog)',
            '管理附属账号': 'Manage sub-accounts', '查看 / 删除附属账号': 'View / delete sub-account',
            '查看今日图片额度': 'View daily image quota', '查询所有账号额度': 'Query all account quotas',
            '主题': 'Theme', '主号': 'Main'
        }
    }
}
