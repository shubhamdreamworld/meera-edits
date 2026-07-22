Place Windows ffmpeg binaries here before building a fully self-contained installer:

```text
bin/
  ffmpeg/
    ffmpeg.exe
    ffprobe.exe
```

If these files are not bundled, the installed app can still use `ffmpeg` and `ffprobe` from PATH or from `FFMPEG_PATH` and `FFPROBE_PATH`.
