import Foundation
import AVFoundation
import CoreMedia
import ScreenCaptureKit

private let PKT_AUDIO: UInt8 = 0x01
private let PKT_STATUS: UInt8 = 0x02
private let TARGET_RATE: Double = 24000.0
private let FRAME_SAMPLES = 480

private let stdoutLock = NSLock()
private var shouldRun = true

private func writePacket(type: UInt8, payload: Data) {
    var len = UInt32(payload.count).littleEndian
    var header = Data([type])
    withUnsafeBytes(of: &len) { header.append(contentsOf: $0) }
    stdoutLock.lock()
    defer { stdoutLock.unlock() }
    FileHandle.standardOutput.write(header)
    if !payload.isEmpty {
        FileHandle.standardOutput.write(payload)
    }
}

private func emitStatus(_ state: String, pid: Int32) {
    let escaped = state
        .replacingOccurrences(of: "\\", with: "\\\\")
        .replacingOccurrences(of: "\"", with: "\\\"")
    let json = "{\"type\":\"status\",\"state\":\"\(escaped)\",\"pid\":\(pid),\"vmAvailable\":false}"
    if let data = json.data(using: .utf8) {
        writePacket(type: PKT_STATUS, payload: data)
    }
}

@available(macOS 13.0, *)
private final class ZoomAudioStreamDelegate: NSObject, SCStreamOutput, SCStreamDelegate {
    private let queueLock = NSLock()
    private var sampleQueue: [Int16] = []
    private var lastNonEmptyAt = Date()
    private var lastDrainAt = Date()
    private var timer: DispatchSourceTimer?

    override init() {
        super.init()
        let t = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .userInteractive))
        t.schedule(deadline: .now() + .milliseconds(20), repeating: .milliseconds(20))
        t.setEventHandler { [weak self] in
            self?.drain20MsFrame()
        }
        t.resume()
        self.timer = t
    }

    func stopTimer() {
        timer?.cancel()
        timer = nil
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio else { return }
        guard CMSampleBufferDataIsReady(sampleBuffer) else { return }
        guard let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
              let asbdPtr = CMAudioFormatDescriptionGetStreamBasicDescription(formatDesc) else { return }
        let asbd = asbdPtr.pointee
        let numFrames = CMSampleBufferGetNumSamples(sampleBuffer)
        if numFrames <= 0 { return }

        var blockBuffer: CMBlockBuffer?
        var audioBufferList = AudioBufferList(
            mNumberBuffers: 1,
            mBuffers: AudioBuffer(mNumberChannels: 1, mDataByteSize: 0, mData: nil)
        )
        let status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sampleBuffer,
            bufferListSizeNeededOut: nil,
            bufferListOut: &audioBufferList,
            bufferListSize: MemoryLayout<AudioBufferList>.size,
            blockBufferAllocator: nil,
            blockBufferMemoryAllocator: nil,
            flags: kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
            blockBufferOut: &blockBuffer
        )
        guard status == noErr, let dataPtr = audioBufferList.mBuffers.mData else { return }

        let channels = max(1, Int(asbd.mChannelsPerFrame))
        let isFloat = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0
        let sampleRate = asbd.mSampleRate > 0 ? asbd.mSampleRate : TARGET_RATE

        var mono = [Float](repeating: 0, count: numFrames)
        if isFloat {
            let ptr = dataPtr.assumingMemoryBound(to: Float.self)
            let isNonInterleaved = (asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0
            if isNonInterleaved {
                for i in 0..<numFrames {
                    mono[i] = ptr[i]
                }
            } else {
                for i in 0..<numFrames {
                    var sum: Float = 0
                    for ch in 0..<channels {
                        sum += ptr[i * channels + ch]
                    }
                    mono[i] = sum / Float(channels)
                }
            }
        } else {
            let ptr = dataPtr.assumingMemoryBound(to: Int16.self)
            for i in 0..<numFrames {
                var sum: Float = 0
                for ch in 0..<channels {
                    sum += Float(ptr[i * channels + ch]) / 32768.0
                }
                mono[i] = sum / Float(channels)
            }
        }

        let step = sampleRate / TARGET_RATE
        var converted: [Int16] = []
        converted.reserveCapacity(Int(Double(numFrames) / step) + 2)
        var pos = 0.0
        while pos < Double(numFrames) {
            let idx = min(numFrames - 1, Int(pos))
            let val = max(-1.0, min(1.0, mono[idx]))
            converted.append(Int16(val * 32767.0))
            pos += step
        }

        queueLock.lock()
        sampleQueue.append(contentsOf: converted)
        lastNonEmptyAt = Date()
        if sampleQueue.count > FRAME_SAMPLES * 12 {
            sampleQueue.removeFirst(sampleQueue.count - FRAME_SAMPLES * 4)
        }
        queueLock.unlock()
    }

    private func drain20MsFrame() {
        var chunk: [Int16]?
        let now = Date()

        queueLock.lock()
        if sampleQueue.count >= FRAME_SAMPLES {
            chunk = Array(sampleQueue.prefix(FRAME_SAMPLES))
            sampleQueue.removeFirst(FRAME_SAMPLES)
            lastDrainAt = now
        } else if sampleQueue.isEmpty && now.timeIntervalSince(lastDrainAt) >= 0.019 && now.timeIntervalSince(lastNonEmptyAt) >= 0.06 {
            chunk = [Int16](repeating: 0, count: FRAME_SAMPLES)
            lastDrainAt = now
        }
        queueLock.unlock()

        if let samples = chunk {
            var data = Data(capacity: samples.count * 2)
            for s in samples {
                var le = s.littleEndian
                withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
            }
            writePacket(type: PKT_AUDIO, payload: data)
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        emitStatus("stream-stopped", pid: 0)
    }
}

@available(macOS 13.0, *)
private final class MacZoomBridgeRunner {
    private var activeStream: SCStream?
    private var activeDelegate: ZoomAudioStreamDelegate?
    private var activePid: Int32 = 0

    func run() async {
        emitStatus("ready", pid: 0)

        while shouldRun {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
                let zoomApp = content.applications.first { app in
                    let bid = app.bundleIdentifier.lowercased()
                    let name = app.applicationName.lowercased()
                    return bid == "us.zoom.xos" || bid == "us.zoom.zoompresence" || name.contains("zoom.us")
                }

                if let app = zoomApp, let display = content.displays.first {
                    if app.processID != activePid || activeStream == nil {
                        await stopActiveStream()
                        try await startStream(display: display, app: app)
                        activePid = app.processID
                        emitStatus("capturing", pid: activePid)
                    }
                } else {
                    if activeStream != nil {
                        await stopActiveStream()
                    }
                    if activePid != 0 {
                        activePid = 0
                    }
                    emitStatus("waiting-zoom", pid: 0)
                }
            } catch {
                await stopActiveStream()
                emitStatus("permission-needed", pid: 0)
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                continue
            }

            try? await Task.sleep(nanoseconds: 1_500_000_000)
        }

        await stopActiveStream()
    }

    private func startStream(display: SCDisplay, app: SCRunningApplication) async throws {
        let filter = SCContentFilter(display: display, including: [app], exceptingWindows: [])
        let config = SCStreamConfiguration()
        config.width = 2
        config.height = 2
        config.minimumFrameInterval = CMTime(value: 1, timescale: 1)
        config.capturesAudio = true
        config.excludesCurrentProcessAudio = true
        config.sampleRate = Int(TARGET_RATE)
        config.channelCount = 1

        let delegate = ZoomAudioStreamDelegate()
        let stream = SCStream(filter: filter, configuration: config, delegate: delegate)
        try stream.addStreamOutput(delegate, type: .audio, sampleHandlerQueue: DispatchQueue.global(qos: .userInteractive))
        try await stream.startCapture()

        self.activeDelegate = delegate
        self.activeStream = stream
    }

    private func stopActiveStream() async {
        activeDelegate?.stopTimer()
        if let stream = activeStream {
            try? await stream.stopCapture()
        }
        activeStream = nil
        activeDelegate = nil
        activePid = 0
    }
}

DispatchQueue.global(qos: .background).async {
    while let line = readLine() {
        if line.trimmingCharacters(in: .whitespacesAndNewlines) == "QUIT" {
            shouldRun = false
            exit(0)
        }
    }
    shouldRun = false
    exit(0)
}

if #available(macOS 13.0, *) {
    let semaphore = DispatchSemaphore(value: 0)
    Task {
        let runner = MacZoomBridgeRunner()
        await runner.run()
        semaphore.signal()
    }
    semaphore.wait()
} else {
    emitStatus("unsupported-macos", pid: 0)
    exit(2)
}
