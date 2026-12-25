$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$pcm = New-Object System.IO.MemoryStream
try {
    $s.SelectVoice('Microsoft Irina Desktop')
    $format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(16000,16,1)
    $s.SetOutputToAudioStream($pcm,$format)
    $s.Speak([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('0J/RgNC40LLQtdGCLCDQv9GA0L7QstC10YDQutCwINC80LjQutGA0L7RhNC+0L3QsA==')))
    $s.SetOutputToNull()
    [Convert]::ToBase64String($pcm.ToArray()) | node.exe "$PSScriptRoot\local-smoke.mjs"
    if ($LASTEXITCODE) { throw 'Local ASR failed' }
} finally {
    $s.Dispose()
    $pcm.Dispose()
}
