#!/bin/sh
# A codec and decode smoke test for the actual binaries in the local image.
# Uses only generated media and requires no network or application credentials.
set -eu

ffmpeg=${VENARYO_FFMPEG_PATH:-/usr/bin/ffmpeg}
ffprobe=${FFPROBE_PATH:-/usr/bin/ffprobe}
"$ffmpeg" -version
"$ffprobe" -version

for tool in "$ffmpeg" "$ffprobe"; do
  libraries=$(ldd "$tool")
  case "$libraries" in
    *'not found'*) printf '%s\n' "$libraries" >&2; exit 1 ;;
  esac
done

scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT

for codec in ac3 eac3; do
  mkdir "$scratch/$codec"
  output="$scratch/$codec"
  "$ffmpeg" -nostdin -v error -xerror \
    -f lavfi -i testsrc2=size=320x180:rate=24 \
    -f lavfi -i sine=frequency=440:sample_rate=48000 \
    -map 0:v:0 -map 1:a:0 -t 3 \
    -vf setsar=1,setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709 \
    -c:v mpeg2video -seq_disp_ext always -g 24 -threads:v 1 \
    -c:a "$codec" -ac 2 -f mpegts "$output/source.ts"

  "$ffmpeg" -nostdin -v error -xerror -i "$output/source.ts" \
    -map 0:v:0 -map 0:a:0 \
    -c:v libx264 -preset fast -profile:v main -level:v 4.0 -g 24 -threads:v 1 \
    -b:v 4M -maxrate 6M -bufsize 12M \
    -c:a aac -profile:a aac_low -ac 2 \
    -f hls -hls_time 1 -hls_list_size 0 -hls_segment_type mpegts \
    -hls_flags independent_segments \
    -hls_segment_filename "$output/segment-%03d.ts" "$output/media.m3u8"

  grep -Fxq '#EXT-X-ENDLIST' "$output/media.m3u8"
  "$ffprobe" -v error -count_frames \
    -show_entries stream=codec_name,profile,nb_read_frames -of json \
    "$output/media.m3u8" > "$output/streams.json"
  node -e '
    const assert = require("node:assert/strict");
    const { streams } = require(process.argv[1]);
    const video = streams.find((s) => s.codec_name === "h264");
    const audio = streams.find((s) => s.codec_name === "aac");
    assert.equal(video?.profile, "Main");
    assert.equal(video?.nb_read_frames, "72");
    assert.equal(audio?.profile, "LC");
    assert(Number(audio?.nb_read_frames) > 0);
  ' "$output/streams.json"
  "$ffmpeg" -nostdin -v error -xerror -i "$output/media.m3u8" \
    -map 0:v:0 -map 0:a:0 -f null -
  printf 'Decoded all 72 H.264 video frames and AAC-LC audio from %s fixture\n' "$codec"
done

# Exercise the audio-only lane with the actual shipped decoder and AAC encoder.
# A decoded frame hash comparison is insensitive to container packetization.
for codec in flac libmp3lame libopus; do
  mkdir "$scratch/$codec"
  output="$scratch/$codec"
  "$ffmpeg" -nostdin -v error -xerror \
    -f lavfi -i testsrc2=size=160x96:rate=12 \
    -f lavfi -i sine=frequency=440:sample_rate=48000 \
    -map 0:v:0 -map 1:a:0 -t 4 \
    -c:v libx264 -g 12 -threads:v 1 -pix_fmt yuv420p \
    -color_primaries bt709 -color_trc bt709 -colorspace bt709 \
    -c:a "$codec" -ac 2 "$output/source.mkv"
  "$ffmpeg" -nostdin -v error -xerror -i "$output/source.mkv" \
    -map 0:v:0 -map 0:a:0 -c:v copy -c:a aac \
    -f hls -hls_time 2 -hls_list_size 0 -hls_segment_type mpegts \
    -hls_segment_filename "$output/segment-%03d.ts" "$output/media.m3u8"
  grep -Fxq '#EXT-X-ENDLIST' "$output/media.m3u8"
  "$ffprobe" -v error -count_frames \
    -show_entries stream=codec_name,profile,channels,nb_read_frames -of json \
    "$output/media.m3u8" > "$output/streams.json"
  node -e '
    const assert = require("node:assert/strict");
    const { streams } = require(process.argv[1]);
    const video = streams.find((s) => s.codec_name === "h264");
    const audio = streams.find((s) => s.codec_name === "aac");
    assert.equal(video?.nb_read_frames, "48");
    assert.equal(audio?.profile, "LC");
    assert.equal(audio?.channels, 2);
    assert(Number(audio?.nb_read_frames) > 0);
  ' "$output/streams.json"
  "$ffmpeg" -nostdin -v error -xerror -i "$output/media.m3u8" \
    -map 0:v:0 -map 0:a:0 -f null -
  for input in source.mkv media.m3u8; do
    "$ffmpeg" -nostdin -v error -xerror -i "$output/$input" \
      -map 0:v:0 -f framemd5 "$output/$input.framemd5"
    awk -F, '/^[0-9]+,/ { print $NF }' "$output/$input.framemd5" > "$output/$input.hashes"
    test "$(wc -l < "$output/$input.hashes")" -eq 48
  done
  cmp "$output/source.mkv.hashes" "$output/media.m3u8.hashes"
  printf 'Preserved all 48 H.264 frames and decoded stereo AAC-LC from %s fixture\n' "$codec"
done

# Exercise the shipped HEVC decoder with both admitted container families.
for container in mkv mp4; do
  mkdir "$scratch/hevc-$container"
  output="$scratch/hevc-$container"
  case "$container" in
    mkv) audio=aac; output_audio=copy ;;
    mp4) audio=ac3; output_audio=aac ;;
  esac
  "$ffmpeg" -nostdin -v error -xerror \
    -f lavfi -i testsrc2=size=320x180:rate=24 \
    -f lavfi -i sine=frequency=440:sample_rate=48000 \
    -map 0:v:0 -map 1:a:0 -t 3 \
    -c:v libx265 -preset ultrafast -threads:v 1 \
    -x265-params 'pools=none:frame-threads=1:log-level=error:keyint=24:min-keyint=24:scenecut=0' \
    -pix_fmt yuv420p \
    -vf setsar=1,setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709 \
    -c:a "$audio" -ac 2 "$output/source.$container"
  "$ffmpeg" -nostdin -v error -xerror -threads 1 -noautorotate -i "$output/source.$container" \
    -map 0:v:0 -map 0:a:0 -c:v libx264 -threads:v 1 -filter_threads 1 \
    -preset veryfast -pix_fmt:v +yuv420p -noautoscale -fps_mode:v passthrough \
    -enc_time_base:v demux \
    -profile:v main -level:v 4.0 -refs:v 2 -b:v 4000000 -maxrate:v 6000000 -bufsize:v 12000000 \
    -x264-params nal-hrd=vbr -color_range:v tv -colorspace:v bt709 -color_primaries:v bt709 -color_trc:v bt709 \
    -force_key_frames 'expr:gte(t,n_forced*2)' -c:a "$output_audio" \
    -f hls -hls_time 2 -hls_list_size 0 -hls_segment_type mpegts \
    -hls_segment_filename "$output/segment-%03d.ts" "$output/media.m3u8"
  grep -Fxq '#EXT-X-ENDLIST' "$output/media.m3u8"
  "$ffprobe" -v error -count_frames -show_entries stream=codec_name,profile,width,height,nb_read_frames,channels -of json \
    "$output/media.m3u8" > "$output/streams.json"
  node -e '
    const assert = require("node:assert/strict");
    const { streams } = require(process.argv[1]);
    const video = streams.find((s) => s.codec_name === "h264");
    const audio = streams.find((s) => s.codec_name === "aac");
    assert.equal(video?.profile, "Main");
    assert.equal(video?.width, 320);
    assert.equal(video?.height, 180);
    assert.equal(video?.nb_read_frames, "72");
    assert.equal(audio?.profile, "LC");
    assert.equal(audio?.channels, 2);
  ' "$output/streams.json"
  # Validate the actual MPEG-TS packet timeline before decoding. The null
  # muxer's default encoder time base can round valid fractional frame times.
  for track in v:0 a:0; do
    "$ffprobe" -v error -select_streams "$track" -show_entries packet=dts -of json \
      "$output/media.m3u8" > "$output/packets.json"
    node -e '
      const assert = require("node:assert/strict");
      const { packets } = require(process.argv[1]);
      assert(packets.length > 1);
      const dts = packets.map(({ dts }) => dts);
      assert(dts.every(Number.isSafeInteger));
      assert(dts.slice(1).every((value, i) => value > dts[i]));
    ' "$output/packets.json"
  done
  "$ffmpeg" -nostdin -v error -xerror -i "$output/media.m3u8" \
    -map 0:v:0 -map 0:a:0 -fps_mode:v passthrough -enc_time_base:v demux -f null - \
    2> "$output/decode-errors.log"
  if [ -s "$output/decode-errors.log" ]; then
    cat "$output/decode-errors.log" >&2
    exit 1
  fi
  printf 'Decoded all 72 H.264 frames and stereo AAC from HEVC Main %s fixture\n' "$container"
done
