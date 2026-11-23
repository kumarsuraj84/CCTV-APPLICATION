# Helpers for the Drishti management deck (CityKart house style: white / red / black, Cambria titles, Calibri text). PowerPoint COM, no installs.
function C($hex) { $r=[Convert]::ToInt32($hex.Substring(0,2),16); $g=[Convert]::ToInt32($hex.Substring(2,2),16); $b=[Convert]::ToInt32($hex.Substring(4,2),16); return [int]($r + 256*$g + 65536*$b) }
$RED='C8102E'; $INK='1A1A1A'; $MUTE='6B6B6B'; $GREY='A6A6A6'; $LIGHT='E0E0E0'; $LINE='D9D9D9'; $PALE='F2F2F2'; $WHITE='FFFFFF'; $TINT='F8DDE1'

function Box($s,$x,$y,$w,$h,$fill,$line,$lw=0.75,$shape=1) {
  $sh=$s.Shapes.AddShape($shape,$x*72,$y*72,$w*72,$h*72)
  if ($fill) { $sh.Fill.Visible=-1; $sh.Fill.Solid(); $sh.Fill.ForeColor.RGB=(C $fill) } else { $sh.Fill.Visible=0 }
  if ($line) { $sh.Line.Visible=-1; $sh.Line.ForeColor.RGB=(C $line); $sh.Line.Weight=[single]$lw } else { $sh.Line.Visible=0 }
  $sh.Shadow.Visible=0
  return $sh
}
function Txt($s,$x,$y,$w,$h,$text,$size=10.5,$bold=$false,$color='1A1A1A',$font='Calibri',$align=1,$anchor=1) {
  $t=$s.Shapes.AddTextbox(1,$x*72,$y*72,$w*72,$h*72)
  $tf=$t.TextFrame; $tf.WordWrap=-1; $tf.AutoSize=0
  $tf.MarginLeft=0; $tf.MarginRight=0; $tf.MarginTop=0; $tf.MarginBottom=0
  $tf.VerticalAnchor=$anchor
  $r=$tf.TextRange; $r.Text=$text
  $r.Font.Name=$font; $r.Font.Size=[single]$size; $r.Font.Bold=$(if($bold){-1}else{0}); $r.Font.Color.RGB=(C $color)
  $r.ParagraphFormat.Alignment=$align
  $t.Height=$h*72
  return $t
}
# Bullets: items are "Lead|rest" (lead in bold) or plain text.
function Bullets($s,$x,$y,$w,$h,$items,$size=10.5,$space=5) {
  $t=Txt $s $x $y $w $h 'x' $size
  $t.TextFrame.TextRange.Text = (($items | ForEach-Object { $_ -replace '\|','' }) -join "`r")
  $tr=$t.TextFrame.TextRange
  $tr.ParagraphFormat.Bullet.Visible=-1; $tr.ParagraphFormat.Bullet.Character=8226; $tr.ParagraphFormat.Bullet.Font.Color.RGB=(C $RED)
  $tr.ParagraphFormat.SpaceAfter=$space
  $t.TextFrame.Ruler.Levels(1).FirstMargin=0; $t.TextFrame.Ruler.Levels(1).LeftMargin=12
  for ($i=0; $i -lt $items.Count; $i++) {
    $parts=$items[$i] -split '\|',2
    if ($parts.Count -eq 2) { $p=$tr.Paragraphs($i+1); $null=$p.Characters(1,$parts[0].Length); $p.Characters(1,$parts[0].Length).Font.Bold=-1 }
  }
  return $t
}
function Panel($s,$x,$y,$w,$h,$title) {
  $null=Box $s $x $y $w $h $WHITE $LINE 0.75
  $null=Box $s $x $y $w 0.04 $RED $null
  $null=Txt $s ($x+0.15) ($y+0.12) ($w-0.3) 0.3 $title 12.5 $true $INK
  return ($y+0.5)
}
function Note($s,$text,$y=6.55) { $null=Txt $s 0.6 $y 12.13 0.3 $text 9.5 $false $MUTE }
function SetNotes($s,$text) { $s.NotesPage.Shapes.Placeholders(2).TextFrame.TextRange.Text=$text }

function Tbl($s,$x,$y,$widths,$rows,$header,$rowh=0.36,$font=10.5,$aligns=$null,$chipcol=-1,$boldfirst=$true) {
  $nr=$rows.Count+1; $nc=$widths.Count
  $tw=($widths | Measure-Object -Sum).Sum
  $sh=$s.Shapes.AddTable($nr,$nc,$x*72,$y*72,$tw*72,($rowh*$nr)*72)
  $tb=$sh.Table
  try { $tb.ApplyStyle('{2D5ABB26-0587-4C30-8999-92F81FD0307C}',$false) } catch {}
  for ($c=1;$c -le $nc;$c++) { $tb.Columns($c).Width=$widths[$c-1]*72 }
  for ($r=1;$r -le $nr;$r++) {
    $tb.Rows($r).Height=$(if($r -eq 1){[Math]::Min($rowh,0.4)}else{$rowh})*72
    for ($c=1;$c -le $nc;$c++) {
      $cell=$tb.Cell($r,$c); $sp=$cell.Shape; $tf=$sp.TextFrame
      $tf.MarginLeft=6; $tf.MarginRight=6; $tf.MarginTop=3; $tf.MarginBottom=3; $tf.VerticalAnchor=3
      if ($r -eq 1) { $txt=$header[$c-1] } else { $txt=$rows[$r-2][$c-1] }
      $tf.TextRange.Text=[string]$txt
      $f=$tf.TextRange.Font; $f.Name='Calibri'; $f.Size=[single]$font
      $sp.Fill.Visible=-1; $sp.Fill.Solid()
      if ($r -eq 1) { $sp.Fill.ForeColor.RGB=(C $INK); $f.Color.RGB=(C $WHITE); $f.Bold=-1 }
      else {
        if ($r % 2 -eq 1) { $sp.Fill.ForeColor.RGB=(C $PALE) } else { $sp.Fill.ForeColor.RGB=(C $WHITE) }
        $f.Color.RGB=(C $INK); $f.Bold=$(if($c -eq 1 -and $boldfirst){-1}else{0})
        if ($c -eq $chipcol) {
          $f.Bold=-1; $tf.TextRange.ParagraphFormat.Alignment=2
          switch -Wildcard ($txt) {
            'Done*' { $sp.Fill.ForeColor.RGB=(C $INK); $f.Color.RGB=(C $WHITE) }
            'Implemented*' { $sp.Fill.ForeColor.RGB=(C $INK); $f.Color.RGB=(C $WHITE) }
            'In progress*' { $sp.Fill.ForeColor.RGB=(C $GREY); $f.Color.RGB=(C $INK) }
            'Built*' { $sp.Fill.ForeColor.RGB=(C $GREY); $f.Color.RGB=(C $INK) }
            'Partially*' { $sp.Fill.ForeColor.RGB=(C $GREY); $f.Color.RGB=(C $INK) }
            'Open*' { $sp.Fill.ForeColor.RGB=(C $RED); $f.Color.RGB=(C $WHITE) }
            'Not*' { $sp.Fill.ForeColor.RGB=(C $RED); $f.Color.RGB=(C $WHITE) }
          }
        }
      }
      if ($aligns -and $c -ne $chipcol) { $tf.TextRange.ParagraphFormat.Alignment=$aligns[$c-1] }
      foreach ($bi in 1,2,3,4) { $bd=$cell.Borders($bi); $bd.Visible=-1; $bd.ForeColor.RGB=(C $LINE); $bd.Weight=[single]0.5 }
    }
  }
  return $sh
}
