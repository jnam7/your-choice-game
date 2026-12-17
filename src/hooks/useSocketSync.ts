import { useEffect, useRef } from 'react'
import { useGameStore } from '../store/gameStore'
import { socket } from '../socket'
import { getChannelIdFromUrl, getChannelRoomName } from '../utils/channel'
import { setMasterVolume as setSoundMasterVolume, setSoundMuted as setGlobalMuted } from '../utils/sound'
import type { Player } from '../types/game'

export function useSocketSync() {
  const store = useGameStore()
  const { syncWithServer, setServerHostUrl, channelId: storeChannelId } = store
  const searchParams = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null
  const hasUrlChannel = searchParams && (searchParams.has('channel') || searchParams.has('ch') || searchParams.has('room'))
  const effectiveChannelId = hasUrlChannel ? getChannelIdFromUrl() : (storeChannelId || '1')
  const lastSyncHashRef = useRef<string>('')

  useEffect(() => {
    if (!socket.connected) {
      socket.connect()
    }

    const applyState = (serverState: any) => {
      if (!serverState) return
      // 다른 채널의 데이터인 경우 무시 (채널 ID가 명시되었는데 현재 채널과 다를 때)
      if (serverState.channelId && serverState.channelId !== effectiveChannelId) {
        return
      }

      let calculatedTimeLeft = serverState.timeLeft
      if (serverState.phase === 'voting' && serverState.votingDeadline) {
        const remainingSec = Math.max(0, Math.ceil((serverState.votingDeadline - Date.now()) / 1000))
        calculatedTimeLeft = remainingSec
      }

      const hash = `${serverState.phase}_${serverState.roundNumber}_${serverState.votingDeadline}_${Boolean(serverState.currentResult)}_${serverState.isPaused}_${serverState.currentQuestion?.id || ''}_${serverState.channelId || ''}`
      if (lastSyncHashRef.current === hash && serverState.phase !== 'voting') {
        // 중복 동기화 방지
      } else {
        lastSyncHashRef.current = hash
      }

      const incomingPlayers: Player[] = Array.isArray(serverState.players)
        ? serverState.players.filter(Boolean)
        : (serverState.players && typeof serverState.players === 'object'
          ? (Object.values(serverState.players).filter(Boolean) as Player[])
          : [])

      const mySavedId = typeof window !== 'undefined'
        ? (localStorage.getItem(`lasttwo_player_id_ch_${effectiveChannelId}`) || (effectiveChannelId === '1' ? localStorage.getItem('lasttwo_player_id') : null))
        : null
      const mySavedNick = typeof window !== 'undefined'
        ? (localStorage.getItem(`lasttwo_player_nickname_ch_${effectiveChannelId}`) || (effectiveChannelId === '1' ? localStorage.getItem('lasttwo_player_nickname') : null))
        : null

      // 게임 진행 중(question 또는 voting)에만 튕김 방지용 자동 재등록 허용
      const isGamePlaying = serverState.phase === 'question' || serverState.phase === 'voting'
      if (isGamePlaying && mySavedId && mySavedNick) {
        const inServer = incomingPlayers.some((p) => p.id === mySavedId || p.nickname === mySavedNick)
        if (!inServer) {
          socket.emit('player:join', { channelId: effectiveChannelId, id: mySavedId, nickname: mySavedNick })
          fetch(`/api/game/join?channel=${effectiveChannelId}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ channelId: effectiveChannelId, id: mySavedId, nickname: mySavedNick }),
          }).catch(() => {})
        }
      }

      syncWithServer({
        channelId: serverState.channelId || effectiveChannelId,
        phase: serverState.phase,
        roundNumber: serverState.roundNumber,
        ...(serverState.ruleMode ? { ruleMode: serverState.ruleMode } : {}),
        qrMode: serverState.qrMode || 'tunnel',
        ...(serverState.serverHostUrl ? { serverHostUrl: serverState.serverHostUrl } : {}),
        currentQuestion: serverState.currentQuestion,
        currentResult: serverState.currentResult,
        ...(Array.isArray(serverState.roundResults) && serverState.roundResults.length > 0 ? { roundResults: serverState.roundResults } : {}),
        isFinals: Boolean(serverState.isFinals),
        isGameOver: Boolean(serverState.isGameOver),
        soleWinnerId: serverState.soleWinnerId || null,
        isPaused: Boolean(serverState.isPaused),
        timeLimit: serverState.timeLimit || 15,
        votingDeadline: serverState.votingDeadline,
        votingEndTime: serverState.votingEndTime || serverState.votingDeadline,
        timeLeft: calculatedTimeLeft,
        players: incomingPlayers,
        votes: serverState.votes || {},
      })
    }

    const handleStateSync = (serverState: any) => {
      applyState(serverState)
    }

    const handleRoundStarted = (data: any) => {
      if (!data) return
      if (data.channelId && data.channelId !== effectiveChannelId) return

      syncWithServer({
        phase: 'voting',
        roundNumber: data.roundNumber || 1,
        currentQuestion: data.question,
        timeLimit: data.timeLimit || 15,
        votingDeadline: data.votingDeadline,
        timeLeft: data.timeLimit || 15,
      })
    }

    const handleForceLobby = (data?: any) => {
      if (data?.channelId && data.channelId !== effectiveChannelId) return

      syncWithServer({
        phase: 'lobby',
        roundNumber: 0,
        currentQuestion: null,
        currentResult: null,
        votes: {},
      })
    }

    const handlePaused = (data: any) => {
      if (data?.channelId && data.channelId !== effectiveChannelId) return
      syncWithServer({
        isPaused: true,
        ...(typeof data?.timeLeft === 'number' ? { timeLeft: data.timeLeft } : {}),
      })
    }

    const handleResumed = (data: any) => {
      if (data?.channelId && data.channelId !== effectiveChannelId) return
      syncWithServer({
        isPaused: false,
        ...(typeof data?.timeLeft === 'number' ? { timeLeft: data.timeLeft } : {}),
        ...(data?.votingDeadline ? { votingDeadline: data.votingDeadline } : {}),
      })
    }

    const handleTunnelUpdated = (newTunnelUrl: string) => {
      if (newTunnelUrl && newTunnelUrl.startsWith('http')) {
        setServerHostUrl(newTunnelUrl)
      }
    }

    const handleVotesUpdate = (data: any) => {
      if (!data) return
      if (data.channelId && data.channelId !== effectiveChannelId) return
      if (data.votes) {
        useGameStore.setState((prev) => ({
          votes: { ...prev.votes, ...data.votes },
        }))
      }
    }

    const handleRevealing = (data: any) => {
      if (data?.channelId && data.channelId !== effectiveChannelId) return
      useGameStore.getState().startRevealing()
    }

    const handlePlayersUpdate = (data: any) => {
      if (!data) return
      if (data.channelId && data.channelId !== effectiveChannelId) return

      let incomingList: Player[] = []
      if (Array.isArray(data)) {
        incomingList = data.filter(Boolean)
      } else if (Array.isArray(data.players)) {
        incomingList = data.players.filter(Boolean)
      } else if (data.player) {
        const current = useGameStore.getState().players
        const exists = current.some((p) => p.id === data.player.id)
        incomingList = exists
          ? current.map((p) => (p.id === data.player.id ? data.player : p))
          : [...current, data.player]
      }
      if (Array.isArray(data) || Array.isArray(data.players) || data.player) {
        syncWithServer({ players: incomingList })
      }
    }

    const fetchLatestState = () => {
      fetch(`/api/game/state?channel=${effectiveChannelId}`)
        .then((res) => {
          if (!res.ok) throw new Error('State fetch failed')
          return res.json()
        })
        .then((data) => {
          if (data && data.phase) {
            applyState(data)
          }
        })
        .catch(() => {})
    }

    const joinChannelRoom = () => {
      const role = typeof window !== 'undefined'
        ? (window.location.pathname.includes('/admin') ? 'admin' : (window.location.pathname.includes('/tv') ? 'tv' : 'player'))
        : 'player'
      socket.emit('join:channel', { channelId: effectiveChannelId, role })
      socket.emit('join:room', { roomId: getChannelRoomName(effectiveChannelId) })
      // 하위 호환성 유지: 1채널은 메인 룸도 함께 조인
      if (effectiveChannelId === '1') {
        socket.emit('join:room', { roomId: 'room:survival_quiz_main' })
        socket.emit('join', 'room:survival_quiz_main')
      }
      fetchLatestState()
    }

    const handleConnect = () => {
      joinChannelRoom()
    }

    const handleIncomingChatMessage = (rawMsg: any) => {
      if (!rawMsg) return
      if (rawMsg.channelId && rawMsg.channelId !== effectiveChannelId) return

      const text = ((rawMsg.text || rawMsg.message || '') + '').trim()
      if (!text) return

      const formatted = {
        id: rawMsg.id || `msg_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        playerId: rawMsg.playerId || 'participant',
        nickname: rawMsg.nickname || '참가자',
        message: text,
        text: text,
        timestamp: rawMsg.timestamp || Date.now(),
        isNotice: Boolean(rawMsg.isNotice),
        roomId: rawMsg.roomId || getChannelRoomName(effectiveChannelId),
      }
      useGameStore.getState().addChatMessage(formatted)
    }

    const handleRuleModeChanged = (data: any) => {
      if (data?.channelId && data.channelId !== effectiveChannelId) return
      const mode = data?.ruleMode || data?.mode
      if ((mode === 'majority' || mode === 'minority') && useGameStore.getState().ruleMode !== mode) {
        useGameStore.setState({ ruleMode: mode })
      }
    }

    const handleVolumeUpdated = (data: any) => {
      if (!data) return
      if (data.channelId && data.channelId !== effectiveChannelId) return
      const updates: any = {}
      if (typeof data.masterVolume === 'number') {
        updates.masterVolume = data.masterVolume
        setSoundMasterVolume(data.masterVolume)
      }
      if (typeof data.isMuted === 'boolean') {
        updates.isMuted = data.isMuted
        setGlobalMuted(data.isMuted)
      }
      if (Object.keys(updates).length > 0) {
        useGameStore.setState(updates)
      }
    }

    const handleQrModeChanged = (data: any) => {
      if (data?.channelId && data.channelId !== effectiveChannelId) return
      const mode = data?.qrMode || data?.mode || data
      if (mode) {
        const isTunnel = mode === 'EXTERNAL' || mode === 'tunnel' || mode === 'lte' || mode === 'external'
        const targetMode = isTunnel ? 'tunnel' : 'wifi'
        if (useGameStore.getState().qrMode !== targetMode) {
          useGameStore.setState({ qrMode: targetMode })
        }
      }
    }

    const handleGameOver = (data: any) => {
      if (data?.channelId && data.channelId !== effectiveChannelId) return
      const currentPlayers = useGameStore.getState().players
      let updatedPlayers: Player[] | undefined
      if (Array.isArray(data?.survivors) && currentPlayers.length > 0) {
        const survivorIds = new Set(data.survivors.map((p: any) => (typeof p === 'string' ? p : p?.id)).filter(Boolean))
        updatedPlayers = currentPlayers.map((p) => ({
          ...p,
          status: survivorIds.has(p.id) ? ('alive' as const) : ('eliminated' as const),
          isAlive: survivorIds.has(p.id),
        }))
      }
      syncWithServer({
        phase: 'gameover',
        isGameOver: true,
        soleWinnerId: data?.soleWinnerId || null,
        ...(updatedPlayers ? { players: updatedPlayers } : {}),
      })
    }

    socket.on('connect', handleConnect)
    socket.on('sync', handleStateSync)
    socket.on('game:sync', handleStateSync)
    socket.on('chat:message', handleIncomingChatMessage)
    socket.on('game:state_sync', handleStateSync)
    socket.on('state:sync', handleStateSync)
    socket.on('admin:sync', handleStateSync)
    socket.on('game:player_joined', handlePlayersUpdate)
    socket.on('player:joined', handlePlayersUpdate)
    socket.on('players:update', handlePlayersUpdate)
    socket.on('game:votes_update', handleVotesUpdate)
    socket.on('votes:update', handleVotesUpdate)
    socket.on('game:revealing', handleRevealing)
    socket.on('revealing', handleRevealing)
    socket.on('game:round_started', handleRoundStarted)
    socket.on('game:force_lobby', handleForceLobby)
    socket.on('game:set_reset', handleForceLobby)
    socket.on('game:paused', handlePaused)
    socket.on('game:resumed', handleResumed)
    socket.on('server:tunnel_updated', handleTunnelUpdated)
    socket.on('game:rule_mode_changed', handleRuleModeChanged)
    socket.on('rule_mode_changed', handleRuleModeChanged)
    socket.on('rule_mode_updated', handleRuleModeChanged)
    socket.on('qr_mode_updated', handleQrModeChanged)
    socket.on('game:qr_mode_changed', handleQrModeChanged)
    socket.on('qr:change', handleQrModeChanged)
    socket.on('qr:changed', handleQrModeChanged)
    socket.on('volume_updated', handleVolumeUpdated)
    socket.on('admin:volume_updated', handleVolumeUpdated)
    socket.on('game:game_over', handleGameOver)

    // 소켓이 이미 연결되어 있으면 바로 조인
    if (socket.connected) {
      joinChannelRoom()
    } else {
      fetchLatestState()
    }

    // 소켓이 아직 연결되지 않았을 경우를 대비한 짧은 주기 폴링 백업
    const pollInterval = setInterval(() => {
      if (!socket.connected) {
        fetchLatestState()
      }
    }, 3000)

    return () => {
      socket.emit('leave:channel', { channelId: effectiveChannelId })
      clearInterval(pollInterval)
      socket.off('connect', handleConnect)
      socket.off('sync', handleStateSync)
      socket.off('game:sync', handleStateSync)
      socket.off('chat:message', handleIncomingChatMessage)
      socket.off('game:state_sync', handleStateSync)
      socket.off('state:sync', handleStateSync)
      socket.off('admin:sync', handleStateSync)
      socket.off('game:player_joined', handlePlayersUpdate)
      socket.off('player:joined', handlePlayersUpdate)
      socket.off('players:update', handlePlayersUpdate)
      socket.off('game:votes_update', handleVotesUpdate)
      socket.off('votes:update', handleVotesUpdate)
      socket.off('game:revealing', handleRevealing)
      socket.off('revealing', handleRevealing)
      socket.off('game:round_started', handleRoundStarted)
      socket.off('game:rule_mode_changed', handleRuleModeChanged)
      socket.off('rule_mode_changed', handleRuleModeChanged)
      socket.off('rule_mode_updated', handleRuleModeChanged)
      socket.off('qr_mode_updated', handleQrModeChanged)
      socket.off('game:qr_mode_changed', handleQrModeChanged)
      socket.off('qr:change', handleQrModeChanged)
      socket.off('qr:changed', handleQrModeChanged)
      socket.off('game:force_lobby', handleForceLobby)
      socket.off('game:set_reset', handleForceLobby)
      socket.off('game:paused', handlePaused)
      socket.off('game:resumed', handleResumed)
      socket.off('server:tunnel_updated', handleTunnelUpdated)
      socket.off('volume_updated', handleVolumeUpdated)
      socket.off('admin:volume_updated', handleVolumeUpdated)
      socket.off('game:game_over', handleGameOver)
    }
  }, [syncWithServer, setServerHostUrl, effectiveChannelId])
}
