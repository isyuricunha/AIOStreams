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

# Verify the shipped AAC encoder and each admitted surround decoder.
for fixture in ac3:mkv eac3:mkv dca:mkv truehd:mkv ac3:mp4 eac3:mp4; do
  codec=${fixture%:*}
  container=${fixture#*:}
  output="$scratch/surround-$codec-$container"
  mkdir "$output"
  case "$codec" in ac3|eac3) set -- -b:a 448k ;; dca|truehd) set -- -strict -2 ;; esac
  lfe=0.05
  # Older DCA fixture encoders attenuate the source LFE. Keep it measurable.
  if [ "$codec" = dca ]; then lfe=0.1; fi
  "$ffmpeg" -nostdin -v error -xerror \
    -f lavfi -i testsrc2=size=160x96:rate=12 \
    -f lavfi -i "aevalsrc=0.05*sin(2*PI*440*t)|0.05*sin(2*PI*480*t)|0.05*sin(2*PI*520*t)|${lfe}*sin(2*PI*60*t)|0.05*sin(2*PI*600*t)|0.05*sin(2*PI*640*t):s=48000:c=5.1(side)" \
    -t 3 -map 0:v:0 -map 1:a:0 -c:v libx264 -threads:v 1 -pix_fmt yuv420p -g 12 \
    -c:a "$codec" "$@" "$output/source.$container"
  "$ffmpeg" -nostdin -v error -xerror -i "$output/source.$container" \
    -map 0:v:0 -map 0:a:0 -c:v copy -c:a aac \
    -af 'pan=5.1|FL=FL|FR=FR|FC=FC|LFE=LFE|BL=SL|BR=SR' -profile:a aac_low -b:a 384k \
    -f hls -hls_time 1 -hls_list_size 0 -hls_segment_filename "$output/segment-%03d.ts" "$output/media.m3u8"
  "$ffprobe" -v error -select_streams a:0 -show_entries stream=codec_name,profile,channels,channel_layout,sample_rate -of json "$output/media.m3u8" > "$output/audio.json"
  node -e 'const a=require("node:assert/strict"), s=require(process.argv[1]).streams[0]; a.equal(s.codec_name,"aac"); a.equal(s.profile,"LC"); a.equal(s.channels,6); a.equal(s.channel_layout,"5.1"); a.equal(s.sample_rate,"48000")' "$output/audio.json"
  "$ffmpeg" -nostdin -v error -xerror -i "$output/media.m3u8" -ss 1 -t 0.5 -map 0:a:0 -c:a pcm_s16le -f s16le "$output/audio.pcm"
  node -e '
    const a=require("node:assert/strict"), p=require("node:fs").readFileSync(process.argv[1]), f=[440,480,520,60,600,640], n=p.length/12;
    a.equal(n,24000); for(let c=0;c<6;c++){const amplitudes=f.map(hz=>{let re=0,im=0;for(let i=0;i<n;i++){const x=p.readInt16LE(12*i+2*c)/32768, t=2*Math.PI*hz*i/48000;re+=x*Math.cos(t);im+=x*Math.sin(t)}return 2*Math.hypot(re,im)/n});a(amplitudes[c]>0.025);a(amplitudes.every((v,j)=>j===c||v<0.1*amplitudes[c]))}
  ' "$output/audio.pcm"
  printf 'Verified six separately decoded AAC-LC channels from %s %s fixture\n' "$codec" "$container"
done

# The shipped binary must support a single-input, dual-output SubRip remux.
# The selected VTT is a worker-internal artifact; no HTTP/player support implied.
output="$scratch/subrip"
mkdir -p "$output/plain" "$output/selected"
printf '1\n00:00:00,500 --> 00:00:01,500\nAlternate only\n' > "$output/alternate.srt"
printf '1\n00:00:00,700 --> 00:00:01,900\nSelected cue\n\n2\n00:00:03,000 --> 00:00:04,000\nLate cue\n' > "$output/selected.srt"
"$ffmpeg" -nostdin -v error -xerror \
  -f lavfi -i testsrc2=size=160x96:rate=12 \
  -f lavfi -i sine=frequency=440:sample_rate=48000 \
  -i "$output/alternate.srt" -i "$output/selected.srt" -t 5 \
  -map 0:v -map 1:a -map 2:s -map 3:s -c:v libx264 -threads:v 1 -g 12 \
  -c:a aac -c:s srt -disposition:s:0 0 -disposition:s:1 forced "$output/source.mkv"
for lane in plain selected; do
  set --
  if [ "$lane" = selected ]; then set -- -map 0:3 -vn -an -dn -map_metadata -1 -map_chapters -1 -c:s webvtt -f webvtt pipe:1; fi
  "$ffmpeg" -nostdin -v error -xerror -f matroska -i "$output/source.mkv" \
    -map 0:0 -map 0:1 -c copy -sn -dn -map_metadata -1 -map_chapters -1 \
    -f hls -hls_time 2 -hls_playlist_type event \
    -hls_segment_filename "$output/$lane/segment-%06d.ts" "$output/$lane/index.m3u8" "$@" > "$output/$lane/subtitle.vtt"
done
cmp "$output/plain/index.m3u8" "$output/selected/index.m3u8"
for segment in "$output/plain"/segment-*.ts; do cmp "$segment" "$output/selected/$(basename "$segment")"; done
node -e '
  const assert=require("node:assert/strict"), fs=require("node:fs");
  const text=fs.readFileSync(process.argv[1],"utf8"); assert(text.startsWith("WEBVTT\n")); assert(text.includes("Selected cue") && text.includes("Late cue")); assert(!text.includes("Alternate only"));
  const times=[...text.matchAll(/(\d\d):(\d\d)\.(\d{3}) --> (\d\d):(\d\d)\.(\d{3})/g)].map(m=>[+m[1]*60000+ +m[2]*1000+ +m[3],+m[4]*60000+ +m[5]*1000+ +m[6]]);
  assert.equal(times.length,2);assert.equal(times[1][0]-times[0][0],2300);assert.equal(times[0][1]-times[0][0],1200);assert.equal(times[1][1]-times[1][0],1000);
' "$output/selected/subtitle.vtt"
printf 'Verified single-pass selected SubRip to WebVTT with byte-identical HLS segments\n'
