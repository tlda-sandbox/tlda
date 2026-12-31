"""Render one course revision in QTM scratch. Only the requested outputs leave the job."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile


def run(*args):
    subprocess.run(args, check=True, stdout=sys.stderr)


def place(source, dest):
    dest.parent.mkdir(parents=True, exist_ok=True)
    if source.is_dir():
        shutil.copytree(source, dest, dirs_exist_ok=True)
    else:
        shutil.copyfile(source, dest)


def render(source, output, *args, wrapper=None):
    output.unlink(missing_ok=True)
    # The course publisher prepares declared notebook formats and checks
    # Quarto's output record for the emitted runtime. It needs stderr intact.
    command = ['quarto', 'render', source, *args]
    if wrapper:
        run('node', wrapper, Path.cwd(), '../plan.json', source, '--', *command)
    else:
        run(*command, '--quiet')
    if not output.is_file() or not output.stat().st_size:
        raise ValueError(f'Quarto did not produce {output} from {source}')
    return output.read_text()


def save_page(archive, book, page, reader, download):
    # Commit a whole page at once, including the files that a later Quarto
    # run might never generate again. A killed write leaves only .partial.
    temporary = archive.with_suffix('.partial')
    with tarfile.open(temporary, 'w:gz', compresslevel=1) as out:
        def add(src, dest):
            out.add(src, arcname=str(dest))

        for prefix in [Path('.'), Path('readers')] if reader else [Path('.')]:
            html = prefix / page
            add(book / html, html)
            files = html.with_name(html.stem + '_files')
            if (book / files).is_dir():
                add(book / files, files)
        if download:
            add(book / download, download)
        for source, dest in [('_book', Path('.')), ('_reader', Path('readers'))]:
            libs = Path(source) / 'site_libs'
            if libs.is_dir():
                add(libs, dest / 'site_libs')
    temporary.replace(archive)


def render_book(plan, result, app, resume=None):
    wrapper = app / 'bin/class-publish-render-book.mjs'
    for path in [wrapper, app / 'dist/classroom-notebook.js', app / 'dist/assets/pdfjs/pdf.worker.min.mjs']:
        if not path.is_file():
            raise ValueError(f'Missing course publisher input {path}')
    print(f'Publisher from {app}', file=sys.stderr)
    config = Path('_quarto.yml')
    original = config.read_text()
    book = result / 'book'
    authored = {r['source']: Path(r['source']).read_bytes() for r in plan['outputs']
                if r['source'].endswith('.solutions.qmd')}
    run('sh', 'bin/setup-fresh-copy.sh')
    run('python3', 'bin/render-landing-page.py', 'index.qmd', result)
    for index, row in enumerate(plan['outputs']):
        page, source = Path(row['file']), Path(row['source'])
        archive = resume / f'{index}.tar.gz' if resume else None
        if archive and archive.is_file():
            with tarfile.open(archive, 'r:gz') as previous:
                previous.extractall(book, filter='data')
            print(f"Resumed {page}", file=sys.stderr, flush=True)
            continue
        print(f"Rendering {page} from {source}", file=sys.stderr, flush=True)
        deck = page.parts[0] == 'decks'
        solutions = page.name.endswith('-solutions.html')
        assignment = page.parts[0] in ('homework', 'exams') and not solutions
        root = source
        if assignment:
            root = source.with_suffix('.handout.qmd')
            run('python3', 'bin/make-handout.py', '--web', source, root)
            run('python3', 'bin/check-artifacts.py', '--master', source, '--handout', root)
            download = source.parent / 'handouts' / (source.stem + '-handout.zip')
            download.unlink(missing_ok=True)
            run('python3', 'bin/build-handouts.py', '--only', source.stem)
        elif solutions:
            root = source.with_suffix('.publish-solutions.qmd')
            if str(source) in authored:
                root.write_bytes(authored[str(source)])
            else:
                run('python3', 'bin/make-handout.py', '--solutions', source, root)
        # Only the render input takes the master's book position. Keep a
        # separately authored key intact even if a handout hook rewrites it.
        if solutions or assignment:
            master = str(source).replace('.solutions.qmd', '.qmd')
            pattern = r'^([ \t]*-[ \t]+)' + re.escape(master) + r'[ \t]*$'
            swapped, count = re.subn(pattern, lambda m: m[1] + str(root), original, flags=re.M)
            if count != 1:
                raise ValueError(f'{master} has {count} book positions')
            config.write_text(swapped)
        out = page if deck else Path('_book') / page
        args = ['-M', 'sidebar:false']
        if deck:
            args.extend(['--profile', 'slides', '--lua-filter', str(Path('bin/deck-workflow.lua').resolve())])
        try:
            html = render(root, out, *args, wrapper=None if deck else wrapper)
        finally:
            config.write_text(original)
        run('python3', 'bin/check-deck-workflow.py', out, root if solutions else source)
        if '__tldaKatexMacros' not in html or not re.search(r'<title>[^<]', html):
            raise ValueError(f'{out} is missing the course macro header or title')
        if deck and ('<div class="reveal' not in html or 'site_libs' in html):
            raise ValueError(f'{out} is not a self-contained course slide deck')
        if assignment and 'callout-solution' in html:
            raise ValueError(f'{out} contains solutions')
        if re.search(r"""<script[^>]+src=["'][^"']*mathjax[^"']*["']|window\.MathJax\s*=""", html, re.I):
            raise ValueError(f'{out} unexpectedly loads MathJax')
        if assignment:
            place(download, book / download)
        files = root.with_name(root.stem + '_files')
        placed = page.with_name(page.stem + '_files')
        companions = files if deck else Path('_book') / files
        if companions.is_dir():
            place(companions, book / placed)
        destination = book / page
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text(html.replace(files.name + '/', placed.name + '/'))
        if row['reader']:
            metadata = Path('reader-links.yml')
            metadata.write_text(f'other-links:\n  - text: Slides\n    href: ../../{page}\n')
            reader = Path('_reader') / page
            text = render(source, reader, '--profile', 'reader', '--to', 'live-html',
                          '--metadata-file', metadata)
            if '<div class="reveal' in text or 'katex' not in text or not re.search(r'<title>[^<]', text):
                raise ValueError(f'{reader} is not the reading view of {source}')
            run('python3', 'bin/check-deck-workflow.py', reader, source)
            place(reader, book / 'readers' / page)
            if (Path('_reader') / files).is_dir():
                place(Path('_reader') / files, book / 'readers' / files)
        if archive:
            save_page(archive, book, page, row['reader'], download if assignment else None)
            print(f"Saved {page}", file=sys.stderr, flush=True)
    for folder, target in [(Path('_book'), book), (Path('_reader'), book / 'readers')]:
        if folder.is_dir() or target.is_dir():
            if (folder / 'site_libs').is_dir():
                place(folder / 'site_libs', target / 'site_libs')
            place(Path('katex-assets'), target / 'katex-assets')
    for asset in plan['assets']:
        if not asset.endswith('-handout.zip'):
            place(Path(asset), book / asset)
        if not (book / asset).is_file():
            raise ValueError(f'Missing book download {asset}')


if __name__ == '__main__':
    if not os.environ.get('SLURM_JOB_ID'):
        sys.exit('This render requires a Slurm allocation')
    render_book(json.loads(Path('../plan.json').read_text()), Path('../result'), Path(sys.argv[1]),
                Path(sys.argv[2]) if len(sys.argv) > 2 else None)
