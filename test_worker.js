const targetBase = process.argv[2] || 'http://localhost:8787';
const apiUrl = targetBase.endsWith('/api/')
  ? targetBase
  : `${targetBase.replace(/\/+$/, '')}/api/`;
const healthUrl = `${apiUrl.replace(/\/api\/$/, '')}/api/health`;

// Minimal valid PDF with realistic résumé text for end-to-end verification
const sampleResumeLines = [
  'ALEX RIVERA - Senior Systems Engineer',
  'Email: alex.rivera@example.com | GitHub: github.com/alexrivera | LinkedIn: linkedin.com/in/alexrivera',
  'SKILLS: Rust, C++, Go, TypeScript, Kubernetes, Distributed Systems, PostgreSQL, Linux',
  'PROFESSIONAL EXPERIENCE:',
  'Senior Systems Engineer, CloudScale Systems (2021 - Present)',
  '- Architected distributed edge proxy handling 120k RPS and reduced p99 latency by 42 percent.',
  '- Led migration of telemetry pipeline to Rust, cutting memory footprint by 60 percent across 400 nodes.',
  'Software Engineer, DataCore Inc (2018 - 2021)',
  '- Built multi-region replication controller achieving 99.99 percent availability.',
  'EDUCATION: B.S. in Computer Science, Binghamton University (2018)'
];

const pdfStreamLines = [
  'BT',
  '/F1 11 Tf',
  '50 740 Td',
  '14 TL',
  ...sampleResumeLines.map((line, i) => `${i === 0 ? '' : 'T* '}(${line.replace(/[()\\]/g, '')}) Tj`),
  'ET'
].join('\n');

const pdfContent = `%PDF-1.4
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R] /Count 1 >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> /MediaBox [0 0 612 792] /Contents 4 0 R >>
endobj
4 0 obj
<< /Length ${pdfStreamLines.length} >>
stream
${pdfStreamLines}
endstream
endobj
xref
0 5
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000113 00000 n 
0000000244 00000 n 
trailer
<< /Size 5 /Root 1 0 R >>
startxref
${280 + pdfStreamLines.length}
%%EOF`;

async function testWorker() {
  console.log(`Checking health endpoint: ${healthUrl}`);
  const healthRes = await fetch(healthUrl);
  console.log('Health status:', healthRes.status, await healthRes.text());

  const formData = new FormData();
  const fileBlob = new Blob([Buffer.from(pdfContent, 'utf-8')], { type: 'application/pdf' });
  formData.append('resume', fileBlob, 'sample_resume.pdf');
  formData.append(
    'jobDescription',
    'Seeking a Senior Systems Engineer experienced in Rust, distributed systems, Kubernetes, and low-latency edge networking.'
  );

  console.log(`Sending NDJSON streaming POST request to ${apiUrl} ...`);
  const response = await fetch(apiUrl, {
    method: 'POST',
    headers: { Accept: 'application/x-ndjson' },
    body: formData
  });

  console.log('Response status:', response.status, 'Content-Type:', response.headers.get('content-type'));
  if (!response.ok) {
    console.error('Error body:', await response.text());
    process.exit(1);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let completed = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const evt = JSON.parse(line);
      if (evt.type === 'progress') {
        console.log(`[${evt.percent}%] ${evt.stage}: ${evt.message}`);
      } else if (evt.type === 'complete') {
        completed = evt;
      } else if (evt.type === 'error') {
        throw new Error(evt.error);
      }
    }
  }

  if (!completed) {
    throw new Error('Stream ended without complete event');
  }

  console.log('SUCCESS! Model:', completed.model, 'Pages:', completed.targetPageCount, 'Extracted chars:', completed.extractedTextLength);
  console.log('Has delimiter:', completed.critique.includes('=== REWRITTEN RESUME ==='));
  console.log('Has contenteditable HTML:', completed.critique.includes('contenteditable="true"'));
}

testWorker().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
