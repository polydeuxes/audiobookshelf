const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const express = require('express')
const http = require('http')
const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const MeController = require('../../../server/controllers/MeController')
const ApiRouter = require('../../../server/routers/ApiRouter')
const SocketAuthority = require('../../../server/SocketAuthority')

describe('Audio bookmarks', () => {
  let user
  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => str ? `${str[0].toUpperCase()}${str.substr(1)}` : ''
    await Database.buildModels()
    for (const level of ['info', 'debug', 'warn', 'error']) sinon.stub(Logger, level)
    user = await Database.userModel.create({ username: 'listener', bookmarks: [] })
  })
  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.close()
  })

  it('persists independent bookmarks for episodes at the same time', async () => {
    await user.createBookmark('show', 42, 'First', 'episode-one')
    await user.createBookmark('show', 42, 'Second', 'episode-two')
    const loaded = await Database.userModel.findByPk(user.id)
    expect(loaded.findBookmark('show', 42, 'episode-one').title).to.equal('First')
    expect(loaded.findBookmark('show', 42, 'episode-two').title).to.equal('Second')
    await loaded.updateBookmark('show', 42, 'Renamed', 'episode-one')
    await loaded.removeBookmark('show', 42, 'episode-two')
    const updated = await Database.userModel.findByPk(user.id)
    expect(updated.bookmarks).to.have.lengthOf(1)
    expect(updated.findBookmark('show', 42, 'episode-one').title).to.equal('Renamed')
  })

  it('retains unattributed entries and book bookmarks independently of episodes', async () => {
    user.bookmarks = [{ libraryItemId: 'show', time: 42, title: 'Unattributed', createdAt: 1 }]
    await user.createBookmark('show', 42, 'Episode', 'episode-one')
    await user.removeBookmark('show', 42, 'episode-one')
    expect(user.findBookmark('show', 42).title).to.equal('Unattributed')
    await user.createBookmark('book', 42, 'Book')
    await user.updateBookmark('book', 42, 'Updated book')
    expect(user.findBookmark('book', 42).title).to.equal('Updated book')
    expect(await user.removeBookmark('book', 42)).to.equal(true)
    expect(user.bookmarks).to.have.lengthOf(1)
  })

  it('does not select or remove episode bookmarks without their episode identity', async () => {
    await user.createBookmark('show', 42, 'Episode', 'episode-one')
    expect(user.findBookmark('show', 42)).to.equal(undefined)
    expect(await user.removeBookmark('show', 42)).to.equal(false)
    const loaded = await Database.userModel.findByPk(user.id)
    expect(loaded.findBookmark('show', 42, 'episode-one').title).to.equal('Episode')
  })

  it('keeps bookmarks in the authenticated user account', async () => {
    const other = await Database.userModel.create({ username: 'other', bookmarks: [] })
    await user.createBookmark('book', 42, 'Mine')
    expect(other.findBookmark('book', 42)).to.equal(undefined)
    expect(await other.removeBookmark('book', 42)).to.equal(false)
    expect(user.findBookmark('book', 42).title).to.equal('Mine')
  })

  for (const isPodcast of [false, true]) {
    it(`persists ${isPodcast ? 'episode' : 'book'} bookmarks through the registered HTTP routes`, async () => {
      const episodeId = isPodcast ? '55555555-5555-4555-8555-555555555555' : undefined
      sinon.stub(Database.libraryItemModel, 'getExpandedById').resolves({ id: 'item', isPodcast, mediaId: 'podcast' })
      sinon.stub(Database.podcastEpisodeModel, 'findOne').resolves({ id: episodeId })
      sinon.stub(user, 'checkCanAccessLibraryItem').returns(true)
      sinon.stub(user, 'toOldJSONForBrowser').returns({ id: user.id })
      sinon.stub(SocketAuthority, 'clientEmitter')
      const app = express()
      app.use(express.json())
      app.use((req, res, next) => {
        req.user = user
        next()
      })
      const api = new ApiRouter({
        auth: { passwordChangeRateLimiter: (req, res, next) => next() },
        apiCacheManager: { middleware: (req, res, next) => next() }
      })
      app.use('/api', api.router)
      const server = http.createServer(app)
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      const base = `http://127.0.0.1:${server.address().port}/api/me`
      const query = episodeId ? `?episode=${episodeId}` : ''
      try {
        let response = await fetch(`${base}/item/item/bookmark`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ time: 42, title: 'First', episodeId })
        })
        expect(response.status).to.equal(200)
        expect((await response.json()).title).to.equal('First')
        response = await fetch(`${base}/item/item/bookmark`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ time: 42, title: 'Renamed', episodeId })
        })
        expect(response.status).to.equal(200)
        expect((await response.json()).title).to.equal('Renamed')
        response = await fetch(`${base}/bookmarks/item${query}`)
        expect(response.status).to.equal(200)
        const { bookmarks } = await response.json()
        expect(bookmarks).to.have.lengthOf(1)
        expect(bookmarks[0].title).to.equal('Renamed')
        const saved = await Database.userModel.findByPk(user.id)
        expect(saved.findBookmark('item', 42, episodeId).title).to.equal('Renamed')
        response = await fetch(`${base}/item/item/bookmark/42${query}`, { method: 'DELETE' })
        expect(response.status).to.equal(200)
        await response.text()
        const loaded = await Database.userModel.findByPk(user.id)
        expect(loaded.bookmarks).to.have.lengthOf(0)
      } finally {
        await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()))
      }
    })
  }

  for (const episodeId of [undefined, '55555555-5555-4555-8555-555555555555']) {
    it(`rejects ${episodeId ? 'wrong-show' : 'missing'} episodes before a podcast write`, async () => {
      sinon.stub(Database.libraryItemModel, 'getExpandedById').resolves({ id: 'show', isPodcast: true, mediaId: 'podcast' })
      sinon.stub(user, 'checkCanAccessLibraryItem').returns(true)
      const episodes = sinon.stub(Database.podcastEpisodeModel, 'findOne').resolves(null)
      const req = { method: 'POST', params: { id: 'show' }, body: { time: 42, title: 'New', episodeId }, user }
      const res = { status: sinon.stub().returnsThis(), send: sinon.spy(), sendStatus: sinon.spy(), json: sinon.spy() }
      await MeController.createBookmark(req, res)
      expect(user.bookmarks).to.have.lengthOf(0)
      expect(res.json.called).to.equal(false)
      if (episodeId) {
        expect(res.sendStatus.calledWith(404)).to.equal(true)
        expect(episodes.firstCall.args[0].where).to.deep.equal({ id: episodeId, podcastId: 'podcast' })
      } else expect(res.status.calledWith(400)).to.equal(true)
    })
  }

  it('does not resolve an episode or mutate bookmarks without library access', async () => {
    sinon.stub(Database.libraryItemModel, 'getExpandedById').resolves({ id: 'show', isPodcast: true })
    sinon.stub(user, 'checkCanAccessLibraryItem').returns(false)
    const episodes = sinon.stub(Database.podcastEpisodeModel, 'findOne')
    const res = { sendStatus: sinon.spy() }
    await MeController.createBookmark({ params: { id: 'show' }, user }, res)
    expect(res.sendStatus.calledWith(403)).to.equal(true)
    expect(episodes.called).to.equal(false)
    expect(user.bookmarks).to.have.lengthOf(0)
  })
})
