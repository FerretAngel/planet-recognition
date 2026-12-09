"""为静态部署准备校验过的 PaddleOCR 官方模型和字符字典。"""
from argparse import ArgumentParser
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import tarfile
from tempfile import NamedTemporaryFile
from urllib.request import urlopen


def prepare(archive_dir: Path | None) -> None:
    """根据固定清单校验并写入浏览器需要的模型文件。

    Args:
        archive_dir: 可选的本地发布包目录，其中采用官方归档文件名。
    Returns:
        None.
    """
    root = Path(__file__).resolve().parents[1]
    manifest = json.loads((root / "src/model-assets.json").read_text())
    for kind, model in manifest["models"].items():
        destination = root / "public/models" / manifest["version"] / kind
        files = model["files"]
        if all((destination / name).is_file() and sha256((destination / name).read_bytes()).hexdigest() == digest
               for name, digest in files.items()):
            continue

        # 先验证归档，按清单读取两个成员，避免释放归档内的其他文件。
        if archive_dir:
            archive = (archive_dir / model["archive"]).read_bytes()
        else:
            with urlopen(manifest["source"] + "/" + model["archive"], timeout=120) as response:
                archive = response.read()
        if sha256(archive).hexdigest() != model["sha256"]:
            raise ValueError(f"{kind} 发布包校验失败")
        with tarfile.open(fileobj=BytesIO(archive)) as bundle:
            for name, digest in files.items():
                content = bundle.extractfile(f"{Path(model['archive']).stem}/{name}").read()
                if sha256(content).hexdigest() != digest:
                    raise ValueError(f"{kind}/{name} 校验失败")
                destination.mkdir(parents=True, exist_ok=True)
                with NamedTemporaryFile(dir=destination, delete=False) as temporary:
                    temporary.write(content)
                Path(temporary.name).replace(destination / name)
        print(f"已校验并准备 {kind} 模型")


if __name__ == "__main__":
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--archive-dir", type=Path)
    prepare(parser.parse_args().archive_dir)
