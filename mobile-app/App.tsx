import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, PermissionsAndroid, Platform, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import {
  useFonts,
  BeVietnamPro_400Regular,
  BeVietnamPro_500Medium,
  BeVietnamPro_600SemiBold,
  BeVietnamPro_700Bold,
  BeVietnamPro_800ExtraBold,
} from '@expo-google-fonts/be-vietnam-pro';

import { TabBar, type Tab } from './src/components/TabBar';
import { AlertScreen } from './src/screens/AlertScreen';
import { ErrorScreen } from './src/screens/ErrorScreen';
import { HistoryScreen } from './src/screens/HistoryScreen';
import { HomeScreen } from './src/screens/HomeScreen';
import { MonitorScreen } from './src/screens/MonitorScreen';
import { SettingsScreen } from './src/screens/SettingsScreen';

import { AlertSys } from './src/features/alerts/AlertSys';
import { startAlertTone, stopAlertTone } from './src/features/alerts/AlertAudio';
import { DrowsinessTracker } from './src/features/drowsiness/DrowsinessState';
import { predictDriverState } from './src/features/drowsiness/randomForest';
import { parseVisionFrame } from './src/features/vision';
import type { CameraFrameEvent } from './modules/safetydriver-camera/src';

import {
  getAlertEvents,
  saveAlertEvent,
  clearAlertEvents,
} from './src/storage/AlertStorage';
import {
  checkDatabaseTables,
  checkDatabaseData,
  createMonitoringSession,
  finishMonitoringSession,
} from './src/storage/Database';

import { colors } from './src/theme';
import {
  defaultSettings,
  type AlertEvent,
  type Metrics,
} from './src/types';

export type AppLifecycleState =
  | 'idle'
  | 'starting'
  | 'monitoring'
  | 'alert'
  | 'noFace'
  | 'error';

const EMPTY_METRICS: Metrics = {
  ear: null,
  mar: null,
  pitchDeg: null,
  fps: null,
  eyesClosedSec: null,
  eyesOpenSec: null,
  noFaceSec: null,
};

type AlertInfo = {
  kind: 'eyesClosed' | 'yawn' | 'headNod';
  detail: string;
};

type SessionEndStatus = 'completed' | 'interrupted';

export default function App() {
  const [fontsLoaded] = useFonts({
    BeVietnamPro_400Regular,
    BeVietnamPro_500Medium,
    BeVietnamPro_600SemiBold,
    BeVietnamPro_700Bold,
    BeVietnamPro_800ExtraBold,
  });

  const [tab, setTab] = useState<Tab>('monitor');
  const [state, setState] = useState<AppLifecycleState>('idle');
  const [settings, setSettings] = useState(defaultSettings);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [errorMessage, setErrorMessage] = useState('Không thể khởi động camera.');
  const [metrics, setMetrics] = useState<Metrics>(EMPTY_METRICS);
  const [modelPrediction, setModelPrediction] = useState<string | null>(null);
  const [faceFound, setFaceFound] = useState<boolean | null>(null);
  const [audioPlaying, setAudioPlaying] = useState(false);
  const [foreground, setForeground] = useState(AppState.currentState !== 'background');
  const [alertInfo, setAlertInfo] = useState<AlertInfo | null>(null);

  // TV5: giữ ID phiên để gắn từng cảnh báo với đúng phiên giám sát.
  const sessionIdRef = useRef<string | null>(null);
  const [events, setEvents] = useState<AlertEvent[]>([]);
  const [historyLoaded, setHistoryLoaded] = useState(false);

  // Giữ bộ đếm và thời gian chờ cảnh báo qua các lần render.
  const alertSys = useMemo(() => new AlertSys(), []);
  const drowsinessTracker = useMemo(() => new DrowsinessTracker(), []);
  const errorAt = useMemo(() => new Date(), [state]);
  const monitoring =
    state === 'monitoring' || state === 'alert' || state === 'noFace';

  // Đọc cấu trúc và dữ liệu SQLite, đồng thời nạp lịch sử cảnh báo.
  useEffect(() => {
    let active = true;

    checkDatabaseTables()
      .then((tables) => {
        console.log('SQLite tables:', tables);
      })
      .catch((error) => {
        console.error('SQLite error:', error);
      });

    checkDatabaseData()
      .then(({ sessions, alerts }) => {
        console.log('===== SQLITE DATA CHECK =====');
        console.log('Monitoring sessions:', sessions);
        console.log('Alert events:', alerts);
      })
      .catch((error) => {
        console.error('SQLite data check error:', error);
      });

    getAlertEvents()
      .then((savedEvents) => {
        if (active) {
          setEvents(savedEvents);
          setHistoryLoaded(true);
        }
      })
      .catch((error) => {
        console.warn('Không thể đọc lịch sử cảnh báo:', error);
        if (active) {
          setHistoryLoaded(true);
        }
      });

    return () => {
      active = false;
    };
  }, []);

  // Theo dõi ứng dụng có đang ở foreground hay không.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      setForeground(next === 'active');
    });
    return () => subscription.remove();
  }, []);

  // Âm thanh chỉ phát khi đang cảnh báo và ứng dụng ở foreground.
  useEffect(() => {
    if (state === 'alert' && foreground) {
      setAudioPlaying(startAlertTone(settings.volume));
    } else {
      stopAlertTone();
      setAudioPlaying(false);
    }
    return () => stopAlertTone();
  }, [state, foreground, settings.volume]);

  const finishActiveSession = useCallback((status: SessionEndStatus) => {
    const sessionId = sessionIdRef.current;
    if (!sessionId) return;

    // Xóa ref trước khi gọi SQLite để tránh kết thúc trùng phiên.
    sessionIdRef.current = null;
    void finishMonitoringSession(sessionId, status).catch((error) => {
      console.error('Cannot finish monitoring session:', error);
    });
  }, []);

  // TV5: lưu cảnh báo theo sessionId. Dữ liệu loại cảnh báo lấy từ bộ nhận diện mới.
  useEffect(() => {
    if (!historyLoaded) return;
    if (state !== 'alert') return;
    if (!settings.saveHistory) return;
    if (!alertInfo) return;

    const sessionId = sessionIdRef.current;
    if (!sessionId) {
      console.warn('Không có phiên giám sát để lưu cảnh báo.');
      return;
    }

    // Lưu sự kiện khi loại cảnh báo đã qua thời gian chờ chống lặp.
    const event = alertSys.trigger({
      kind: alertInfo.kind,
      detail: alertInfo.detail,
    });
    if (!event) return;

    setEvents((current) =>
      [event, ...current].sort((a, b) => b.at.getTime() - a.at.getTime()),
    );

    void saveAlertEvent(sessionId, event).catch((error) => {
      console.warn('Không thể lưu cảnh báo:', error);
    });
  }, [state, settings.saveHistory, historyLoaded, alertSys, alertInfo]);

  // Bộ đếm thời gian chỉ chạy khi camera đã bắt đầu giám sát.
  useEffect(() => {
    if (!monitoring) return;

    const id = setInterval(() => setElapsedSec((seconds) => seconds + 1), 1000);
    return () => clearInterval(id);
  }, [monitoring]);

  const start = useCallback(async () => {
    if (Platform.OS === 'android') {
      try {
        const permission = await PermissionsAndroid.request(
          PermissionsAndroid.PERMISSIONS.CAMERA,
        );
        if (permission !== PermissionsAndroid.RESULTS.GRANTED) {
          setErrorMessage(
            'Quyền camera bị từ chối. Hãy cấp quyền camera trong cài đặt Android rồi thử lại.',
          );
          setState('error');
          return;
        }
      } catch (error) {
        console.warn('Không thể yêu cầu quyền camera:', error);
        setErrorMessage('Không thể yêu cầu quyền camera trên thiết bị Android.');
        setState('error');
        return;
      }
    }

    try {
      // Nếu còn phiên cũ chưa kết thúc, đánh dấu phiên đó bị gián đoạn.
      const previousSessionId = sessionIdRef.current;
      if (previousSessionId) {
        sessionIdRef.current = null;
        await finishMonitoringSession(previousSessionId, 'interrupted');
      }

      const sessionId = await createMonitoringSession();
      sessionIdRef.current = sessionId;
    } catch (error) {
      console.error('Cannot create monitoring session:', error);
      setErrorMessage('Không thể tạo phiên giám sát trong cơ sở dữ liệu.');
      setState('error');
      return;
    }

    drowsinessTracker.reset();
    alertSys.resetCooldowns();
    setMetrics(EMPTY_METRICS);
    setModelPrediction(null);
    setFaceFound(null);
    setAlertInfo(null);
    setErrorMessage('');
    setElapsedSec(0);
    setState('starting');
  }, [alertSys, drowsinessTracker]);

  const onCameraReady = useCallback(() => {
    setState((current) => (current === 'starting' ? 'monitoring' : current));
  }, []);

  const onCameraError = useCallback(
    (message: string) => {
      stopAlertTone();
      setAudioPlaying(false);
      setErrorMessage(message);
      setState((current) =>
        current === 'starting' ||
        current === 'monitoring' ||
        current === 'noFace' ||
        current === 'alert'
          ? 'error'
          : current,
      );
      finishActiveSession('interrupted');
    },
    [finishActiveSession],
  );

  const stop = useCallback(() => {
    stopAlertTone();
    drowsinessTracker.reset();
    setElapsedSec(0);
    setMetrics(EMPTY_METRICS);
    setModelPrediction(null);
    setFaceFound(null);
    setAlertInfo(null);
    setState('idle');
    finishActiveSession('completed');
  }, [drowsinessTracker, finishActiveSession]);

  const clearHistory = useCallback(async () => {
    try {
      await clearAlertEvents();
      setEvents([]);
      console.log('SQLite: Alert history cleared successfully');
    } catch (error) {
      console.error('Cannot clear alert history:', error);
    }
  }, []);

  const onCameraFrame = useCallback(
    (nativeFrame: CameraFrameEvent) => {
      // Kiểm tra dữ liệu từ camera native trước khi đưa vào bộ nhận diện.
      const frame = parseVisionFrame(nativeFrame);
      if (!frame) {
        onCameraError(
          'Frame camera không đúng hợp đồng dữ liệu; quá trình giám sát đã dừng.',
        );
        return;
      }

      const { metrics: nextMetrics, result, pitchDev } = drowsinessTracker.update(
        frame,
        settings,
      );
      // Dự đoán AI dùng để hiển thị. Luật giám sát quyết định cảnh báo.
      const prediction = predictDriverState(nextMetrics.ear, nextMetrics.mar, pitchDev);
      setModelPrediction(
        prediction ? `${prediction.label} · ${Math.round(prediction.confidence * 100)}%` : null,
      );
      setMetrics(nextMetrics);
      setFaceFound(
        frame.status === 'FACE_DETECTED'
          ? true
          : frame.status === 'NO_FACE'
            ? false
            : null,
      );

      if (result.status === 'drowsy') {
        const kind = result.alertKind ?? 'eyesClosed';
        setAlertInfo((current) =>
          current?.kind === kind
            ? current
            : {
                kind,
                detail: result.reasons.join(' · '),
              },
        );
      } else if (
        result.status === 'noFace' ||
        (result.status === 'awake' && (nextMetrics.eyesOpenSec ?? 0) >= 3)
      ) {
        setAlertInfo(null);
      }

      setState((current) => {
        // Không để frame đang xử lý dở khởi động lại giám sát sau khi Stop hoặc lỗi.
        if (current === 'idle' || current === 'error') return current;
        if (result.status === 'noFace') return 'noFace';
        if (result.status === 'drowsy') return 'alert';
        if (
          current === 'alert' &&
          (result.status !== 'awake' || (nextMetrics.eyesOpenSec ?? 0) < 3)
        ) {
          return 'alert';
        }
        return 'monitoring';
      });
    },
    [drowsinessTracker, onCameraError, settings],
  );

  const changeTab = useCallback(
    (nextTab: Tab) => {
      if (nextTab !== 'monitor' && state !== 'idle' && state !== 'error') {
        stop();
      }
      setTab(nextTab);
    },
    [state, stop],
  );

  if (!fontsLoaded) {
    return <View style={{ flex: 1, backgroundColor: colors.bg }} />;
  }

  const alerting = tab === 'monitor' && state === 'alert';

  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      <View style={{ flex: 1, backgroundColor: colors.bg }}>
        {alerting ? (
          <AlertScreen
            metrics={metrics}
            modelPrediction={modelPrediction}
            settings={settings}
            alertDetail={alertInfo?.detail ?? 'Dấu hiệu cần chú ý được phát hiện.'}
            audioPlaying={audioPlaying}
            onStop={stop}
            onCameraReady={onCameraReady}
            onCameraError={onCameraError}
            onCameraFrame={onCameraFrame}
          />
        ) : tab === 'history' ? (
          <HistoryScreen
            events={settings.saveHistory ? events : []}
            onClear={clearHistory}
          />
        ) : tab === 'settings' ? (
          <SettingsScreen settings={settings} onChange={setSettings} />
        ) : state === 'idle' ? (
          <HomeScreen onStart={start} />
        ) : state === 'error' ? (
          <ErrorScreen
            code="CAMERA_UNAVAILABLE"
            message={errorMessage}
            at={errorAt}
            onRetry={start}
          />
        ) : (
          <MonitorScreen
            modelPrediction={modelPrediction}
            faceFound={state === 'starting' ? null : faceFound}
            starting={state === 'starting'}
            elapsedSec={elapsedSec}
            metrics={metrics}
            settings={settings}
            onStop={stop}
            onCameraReady={onCameraReady}
            onCameraError={onCameraError}
            onCameraFrame={onCameraFrame}
          />
        )}
        {alerting ? null : <TabBar active={tab} onChange={changeTab} />}
      </View>
    </SafeAreaProvider>
  );
}
