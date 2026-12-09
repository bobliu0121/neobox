import { useEffect } from "react";
import { Center, Spinner } from "@chakra-ui/react";
import { useMusicStore } from "@/stores/music-store";
import { ExpandedPlayer } from "./MusicPage";

/**
 * 双击 `.nbmusic` 时使用的纯播放器页。
 *
 * 只渲染展开播放器本体，没有搜索、歌单、侧边栏，也没有“收起”按钮；
 * 当前歌曲还没导入完成时显示一个加载圈，导入完成后由播放器接管整个窗口。
 */
export default function NbmusicPlayerPage() {
  const currentSong = useMusicStore((s) => s.currentSong);
  // 歌单容器（或其展开出来的单曲）：默认列表循环，并保留播放队列等按钮
  const isPlaylist = !!currentSong?._nbmusicPlaylist || !!currentSong?._nbmusicFromPlaylist;

  // 纯播放器不挂载 MusicPage，但 openAudioFile / playSong 依赖 store 里的 audioRef。
  // 这里必须自己创建并注册音频元素，否则启动时会一直等不到 audioRef，卡在加载页。
  useEffect(() => {
    const state = useMusicStore.getState();
    const hadAudio = !!state.audioRef;
    const audio = state.audioRef ?? new Audio();

    if (!audio.crossOrigin) audio.crossOrigin = "anonymous";
    if (audio.preload !== "metadata") audio.preload = "metadata";

    if (!hadAudio) {
      audio.addEventListener("ended", () => {
        useMusicStore.getState().nextTrack();
      });
    }

    state.setAudioRef(audio);
    void (async () => {
      await useMusicStore.getState().init();
      // 单个 nbmusic 保持单曲循环；歌单容器用列表循环，否则只放第一首
      if (useMusicStore.getState().currentSong?._nbmusicFromPlaylist || useMusicStore.getState().currentSong?._nbmusicPlaylist) {
        useMusicStore.setState({ playMode: "list", singleLoopOnly: false });
      } else {
        useMusicStore.setState({ playMode: "one", singleLoopOnly: true });
      }
    })();
  }, []);

  // 后续切歌（歌单展开、下一首）时的兜底：
  // 歌单里绝不能锁成单曲循环，但也不能每次切歌都把用户选的「随机 / 顺序」改回列表循环 ——
  // 默认的列表循环只在上面 init 那一次给，之后完全交给用户。
  useEffect(() => {
    if (!currentSong) return;
    if (isPlaylist) {
      if (useMusicStore.getState().singleLoopOnly) {
        useMusicStore.setState({ singleLoopOnly: false });
      }
    } else {
      useMusicStore.setState({ playMode: "one", singleLoopOnly: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlaylist, currentSong?.id]);

  // 纯播放器不自动开启桌面歌词：默认关闭，完全由播放器按钮手动开关。

  if (!currentSong) {
    return (
      <Center h="100vh" w="100vw">
        <Spinner size="xl" />
      </Center>
    );
  }

  return <ExpandedPlayer onClose={() => {}} playerOnly />;
}
