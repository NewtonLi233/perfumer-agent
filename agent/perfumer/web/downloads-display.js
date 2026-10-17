(function (root) {
  function compact(body, session, language) {
    if (!body || !session) return;
    const zh = language === 'zh';
    const bundleURL = '/api/sessions/' + encodeURIComponent(session) + '/results.zip';
    const bundleLabel = zh ? '下载本会话全部结果（ZIP）' : 'Download all conversation results (ZIP)';
    for (const heading of body.querySelectorAll('p > strong:only-child')) {
      if (!['计算文件下载', 'Calculation downloads'].includes(heading.textContent.trim())) continue;
      const paragraph = heading.parentElement, list = paragraph.nextElementSibling;
      if (list?.tagName !== 'UL') continue;
      const links = [...list.querySelectorAll('a')];
      if (!links.length || !links.every(a => {
        try { return new URL(a.href).origin === location.origin && new URL(a.href).pathname.startsWith('/artifacts/' + encodeURIComponent(session) + '/'); }
        catch { return false; }
      })) continue;
      const block = document.createElement('section');
      block.className = 'downloads-bundle';
      const link = document.createElement('a');
      link.href = bundleURL; link.className = 'download-bundle-link'; link.textContent = bundleLabel;
      const details = document.createElement('details'), summary = document.createElement('summary');
      details.className = 'download-files';
      summary.textContent = zh ? `单独下载文件（${links.length}）` : `Individual files (${links.length})`;
      details.append(summary); block.append(link, details);
      paragraph.replaceWith(block); details.append(list);
    }
    for (const link of body.querySelectorAll('a')) {
      if (link.getAttribute('href') !== bundleURL) continue;
      link.classList.add('download-bundle-link');
      link.textContent = bundleLabel;
      const parent = link.closest('p'), next = parent?.nextElementSibling;
      if (next?.tagName === 'DETAILS') next.classList.add('download-files');
    }
    for (const details of body.querySelectorAll('details.download-files')) {
      const summary = details.querySelector(':scope > summary'), count = details.querySelectorAll('a').length;
      if (summary) summary.textContent = zh ? `单独下载文件（${count}）` : `Individual files (${count})`;
    }
  }
  root.PerfumerDownloads = {compact};
})(window);
