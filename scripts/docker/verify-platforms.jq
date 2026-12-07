# BuildKit emits one runnable image and one linked attestation manifest per platform.
def images: [.manifests[] | select(.platform.os == "linux")];
def attestations: [.manifests[] | select(.platform == {"os":"unknown","architecture":"unknown"})];
.mediaType == "application/vnd.oci.image.index.v1+json"
and .schemaVersion == 2
and ([images[].platform.architecture] | sort) == ($arches | sort)
and ([attestations[].annotations["vnd.docker.reference.digest"]] | sort) == ([images[].digest] | sort)
and all(attestations[]; .annotations["vnd.docker.reference.type"] == "attestation-manifest")
and (.manifests | length) == (2 * ($arches | length))
and all(.manifests[];
    .mediaType == "application/vnd.oci.image.manifest.v1+json"
    and (.digest | test("^sha256:[a-f0-9]{64}$")) and .size > 0)
